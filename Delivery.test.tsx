import { expect, open, test } from "nsh/test";

// Adjacent child-session deliveries: one quiet aggregate divider, expansion,
// session navigation, adjacency rules, and localized copy.
//
//   nsh test Delivery.test.tsx

const envelope = (from: string, title: string, text: string, status = "idle", at?: number) =>
  `<pipi-message from="${from}" title="${title}" agent="Pi" status="${status}"${at === undefined ? "" : ` at="${at}"`}>\n${text}\n</pipi-message>`;

const daemonSeeds = (children: { id: string; title: string }[]) => {
  const now = Date.now();
  return [
    {
      id: "s_pip", title: "Pip", titleLocked: true, persona: true,
      cwd: "/Users/pip/.pipi/persona", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 60_000, lastActive: now - 5_000,
    },
    ...children.map((child, index) => ({
      id: child.id, title: child.title, titleLocked: true, parentId: "s_pip", initiator: "s_pip",
      cwd: "/Users/pip/code/pipi", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: false,
      depth: 1, createdAt: now - 30_000 + index, lastActive: now - 1_000,
    })),
  ];
};

const launch = (history: object[], children: { id: string; title: string }[], locale = "en-US") =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale,
    clock: {},
    reducedMotion: true,
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(history),
      "harness.daemonSessions": JSON.stringify(daemonSeeds(children)),
    },
  });

const openPip = async (app: Awaited<ReturnType<typeof launch>>) => {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
};

test("a same-session delivery run folds into one divider, expands and collapses, and its open button reaches the child", async () => {
  const title = "Refactor bubble sending";
  const child = { id: "s_child_a", title };
  const body = [1, 2, 3].map((n) => envelope(child.id, title, `Answer ${n}`)).join("\n");
  const app = await launch([{ role: "user", content: body, timestamp: 1 }], [child]);
  await openPip(app);

  await app.waitFor(`text:3 replies from “${title}”`);
  expect(app.count("id:delivery-group")).toBe(1);
  expect(app.count(`text:Answer from ${title}`)).toBe(0);
  expect(app.count(`id:delivery-group-open-${child.id}`)).toBe(0);

  await app.press("id:delivery-group");
  await app.waitFor(`id:delivery-group-open-${child.id}`);
  expect(app.count("text:×3")).toBe(1);
  await app.press("id:delivery-group");
  await app.waitUntil(() => app.count(`id:delivery-group-open-${child.id}`) === 0);

  await app.press(`label:Open ${title}`);
  await app.waitFor("text:What are we building?", { timeout: 10_000 });
});

test("a cross-session delivery run dedupes entries in first-arrival order and an entry opens its session", async () => {
  const audit = { id: "s_child_audit", title: "Audit API" };
  const tests = { id: "s_child_tests", title: "Fix tests" };
  const body = [
    envelope(audit.id, audit.title, "Audit answer 1"),
    envelope(tests.id, tests.title, "Test answer 1"),
    envelope(audit.id, audit.title, "Audit answer 2"),
    envelope(tests.id, tests.title, "Test answer 2"),
  ].join("\n");
  const app = await launch([{ role: "user", content: body, timestamp: 1 }], [audit, tests]);
  await openPip(app);

  await app.waitFor("text:4 replies from 2 sessions");
  expect(app.count("id:delivery-group")).toBe(1);
  await app.press("id:delivery-group");
  await app.waitFor(`id:delivery-group-open-${audit.id}`);
  await app.waitFor(`id:delivery-group-open-${tests.id}`);
  expect(app.count("text:×2")).toBe(2);
  const auditBox = app.layout(`id:delivery-group-open-${audit.id}`)!;
  const testsBox = app.layout(`id:delivery-group-open-${tests.id}`)!;
  expect(auditBox.y).toBeLessThan(testsBox.y);

  await app.press(`id:delivery-group-open-${tests.id}`);
  await app.waitFor("text:What are we building?", { timeout: 10_000 });
});

test("a live adjacent delivery grows the aggregate in place, with no blank frame or vertical jump", async () => {
  const title = "Chain task";
  const child = { id: "s_child_chain", title };
  const first = envelope(child.id, title, "First answer\n\ndelivery-chain");
  const app = await launch([], [child]);
  await openPip(app);
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitFor("label:Message");

  // Warm the persona session all the way into its attached process first. The welcome
  // itself is an ahead-of-attach surface; sending the delivery before the landing would
  // only test the switching hold, not live delivery aggregation.
  await app.type("label:Message", "warm up");
  await app.submit("label:Message");
  await app.waitFor("text:Here is the plan.", { timeout: 10_000 });

  await app.paste("label:Message", { text: first });
  await app.submit("label:Message");
  await app.waitFor(`text:Answer from ${title}`, { timeout: 10_000 });
  const singleBox = app.layout(`text:Answer from ${title}`)!;

  let blankFrames = 0;
  let groupedBox: ReturnType<typeof app.layout> | undefined;
  for (let elapsed = 0; elapsed < 5_000; elapsed += 16) {
    const singleVisible = app.count(`text:Answer from ${title}`) > 0;
    const groupVisible = app.count(`text:2 replies from “${title}”`) > 0;
    if (!singleVisible && !groupVisible) blankFrames++;
    if (groupVisible) {
      groupedBox = app.layout(`text:2 replies from “${title}”`);
      break;
    }
    await app.wait(16);
  }

  expect(groupedBox).toBeDefined();
  expect(blankFrames).toBe(0);
  expect(Math.abs((groupedBox?.y ?? 0) - singleBox.y)).toBeLessThanOrEqual(1);
  expect(app.count("text:<no-reply/>")).toBe(0);
  expect(app.count("text:Progress updated.")).toBe(0);
});


test("one delivery wake orders its session summaries strictly by timestamp on reload", async () => {
  const slow = { id: "s_child_slow", title: "Slow task" };
  const fast = { id: "s_child_fast", title: "Fast task" };
  const body = [
    envelope(slow.id, slow.title, "slow later answer", "idle", 30),
    envelope(fast.id, fast.title, "fast first answer", "idle", 10),
    envelope(slow.id, slow.title, "slow middle answer", "idle", 20),
  ].join("\n");
  const app = await launch([{ role: "user", content: body, timestamp: 1 }], [slow, fast]);
  await openPip(app);
  await app.waitFor("text:3 replies from 2 sessions");
  await app.press("id:delivery-group");
  await app.waitFor(`id:delivery-group-open-${fast.id}`);
  const fastBox = app.layout(`id:delivery-group-open-${fast.id}`)!;
  const slowBox = app.layout(`id:delivery-group-open-${slow.id}`)!;
  expect(fastBox.y).toBeLessThan(slowBox.y);
});

test("deliveries separated by a visible bubble stay single and never aggregate across it", async () => {
  const audit = { id: "s_child_audit", title: "Audit API" };
  const tests = { id: "s_child_tests", title: "Fix tests" };
  const app = await launch(
    [
      { role: "user", content: envelope(audit.id, audit.title, "Audit answer"), timestamp: 1 },
      { role: "user", content: "a visible note", timestamp: 2 },
      { role: "user", content: envelope(tests.id, tests.title, "Test answer"), timestamp: 3 },
    ],
    [audit, tests],
  );
  await openPip(app);

  await app.waitFor(`text:Answer from ${audit.title}`);
  await app.waitFor(`text:Answer from ${tests.title}`);
  expect(app.count("id:delivery-group")).toBe(0);
  expect(app.count("text:a visible note")).toBe(1);
});

test("aggregate delivery copy localizes the same-session and cross-session counts", async () => {
  const one = { id: "s_child_same", title: "重构气泡发送" };
  const two = { id: "s_child_other", title: "核查版本发布" };
  const sameBody = [1, 2, 3].map((n) => envelope(one.id, one.title, `回答 ${n}`)).join("\n");
  const same = await launch([{ role: "user", content: sameBody, timestamp: 1 }], [one], "zh-CN");
  await openPip(same);
  await same.waitFor(`text:「${one.title}」的 3 条回答`);

  const crossBody = [
    envelope(one.id, one.title, "回答 1"),
    envelope(two.id, two.title, "回答 2"),
  ].join("\n");
  const cross = await launch([{ role: "user", content: crossBody, timestamp: 1 }], [one, two], "zh-CN");
  await openPip(cross);
  await cross.waitFor("text:收到 2 个会话的 2 条回答");
});
