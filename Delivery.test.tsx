import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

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

const launch = (history: object[], children: { id: string; title: string }[], locale = "en-US", extraStorage: Record<string, string> = {}) =>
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
      ...extraStorage,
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

  await app.waitUntil(() => (app.layout("id:pip-working-footer")?.height ?? 0) <= 0.5, { timeout: 10_000 });
  const bubbleCount = app.count("id:pip-sms-bubble");
  const bubbleBefore = app.layout(`id:pip-sms-bubble >> nth=${bubbleCount - 1}`)!;

  await app.paste("label:Message", { text: first });
  await app.submit("label:Message");
  await app.waitFor(`text:Answer from ${title}`, { timeout: 10_000 });
  const singleBox = app.layout(`text:Answer from ${title}`)!;
  const singleRow = app.layout("id:delivery-row")!;
  expect(singleRow.height).toBe(28);

  let blankFrames = 0;
  let maxRise = 0;
  let maxFooterHeight = 0;
  let groupedBox: ReturnType<typeof app.layout> | undefined;
  for (let elapsed = 0; elapsed < 5_000; elapsed += 16) {
    const bubbleNow = app.layout(`id:pip-sms-bubble >> nth=${bubbleCount - 1}`);
    if (bubbleNow) maxRise = Math.max(maxRise, bubbleBefore.y - bubbleNow.y);
    maxFooterHeight = Math.max(maxFooterHeight, app.layout("id:pip-working-footer")?.height ?? 0);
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
  const groupRow = app.layout("id:delivery-group")!;
  expect(groupRow.height).toBe(28);
  expect(Math.abs(groupRow.y - singleRow.y)).toBeLessThanOrEqual(1);
  expect(maxRise).toBeLessThanOrEqual(52.5);
  expect(maxFooterHeight).toBeLessThanOrEqual(0.5);
  expect(app.count("text:<no-reply/>")).toBe(0);
  expect(app.count("text:Progress updated.")).toBe(0);
});

test("an expanded single delivery stays expanded when it becomes an aggregate", async () => {
  const title = "Expanded chain task";
  const child = { id: "s_child_expanded_chain", title };
  const first = envelope(child.id, title, "First answer\n\ndelivery-chain");
  const app = await launch([], [child]);
  await openPip(app);
  await app.waitFor("label:Message");

  await app.paste("label:Message", { text: first });
  await app.submit("label:Message");
  await app.waitFor("id:delivery-row", { timeout: 10_000 });
  await app.press("id:delivery-row");
  await app.waitFor("text:First answer");

  await app.waitFor("id:delivery-group", { timeout: 10_000 });
  await app.waitFor(`id:delivery-group-open-${child.id}`);
  expect(app.count("text:×2")).toBe(1);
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
    envelope(one.id, one.title, "回答 3"),
  ].join("\n");
  const cross = await launch([{ role: "user", content: crossBody, timestamp: 1 }], [one, two], "zh-CN");
  await openPip(cross);
  await cross.waitFor("text:收到 2 个会话的 3 条回答");
});


const DELIVERY_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const deliveryImageBlock = () => ({ type: "image" as const, data: DELIVERY_PIXEL_PNG, mimeType: "image/png" });

const realAttachmentWire = (input: {
  from: string;
  title: string;
  body: string;
  images: readonly { path: string; bytes: number }[];
  file: { path: string; bytes: number };
}) =>
  [
    `<pipi-message from="${input.from}" title="${input.title}" agent="Antigravity" status="working" at="1796141630318">`,
    input.body,
    "</pipi-message>",
    "",
    "Attachments supplied with this message. These exact local paths are authoritative; read them directly when visual or file details matter.",
    ...input.images.map(
      (image) => `- image: ${JSON.stringify(image.path)} (image/png, 1x1, ${image.bytes} bytes) — also attached inline as image input`,
    ),
    `- file: ${JSON.stringify(input.file.path)} (video/mp4, ${input.file.bytes} bytes)`,
    "",
    ...input.images.map((image) => `<attachment path="${image.path}" kind="image" mime="image/png" size="${image.bytes}" />`),
    `<attachment path="${input.file.path}" kind="file" mime="video/mp4" size="${input.file.bytes}" />`,
  ].join("\n");

async function expectCleanAttachmentDelivery(app: Awaited<ReturnType<typeof launch>>, title: string, body: string, videoName: string) {
  await app.waitFor(`text:Answer from ${title}`, { timeout: 10_000 });
  expect(app.count("id:delivery-row")).toBe(1);
  expect(app.texts().some((text) => text.includes("<pipi-message"))).toBe(false);
  expect(app.texts().some((text) => text.includes("Attachments supplied with this message"))).toBe(false);
  expect(app.texts().some((text) => text.includes("<attachment"))).toBe(false);

  await app.press("id:delivery-row");
  await app.waitFor(`text:${body}`);
  await app.waitUntil(() => app.count("id:media-image-card") === 2);
  expect(app.count("id:media-file-card")).toBe(1);
  await app.waitFor(`text:${videoName}`);
  expect(app.texts().some((text) => text.includes("<pipi-message"))).toBe(false);
  expect(app.texts().some((text) => text.includes("Attachments supplied with this message"))).toBe(false);
  expect(app.texts().some((text) => text.includes("<attachment"))).toBe(false);
}

test("a session_send delivery with two images and an mp4 is clean and identical live and reloaded", async () => {
  const tmp = tempDir("pipi-delivery-ui");
  await fs.mkdir(tmp, { recursive: true });
  const imageA = `${tmp}/cover-a.png`;
  const imageB = `${tmp}/cover-b.png`;
  const video = `${tmp}/kinetic-showreel.mp4`;
  const png = Buffer.from(DELIVERY_PIXEL_PNG, "base64");
  await fs.writeFile(imageA, png);
  await fs.writeFile(imageB, png);
  await fs.writeFile(video, Buffer.from("pipi delivery video fixture"));

  const child = { id: "s_music_master", title: "音乐动画鉴赏大师" };
  const body = "嘿，这边是音乐动画鉴赏大师来同步一个刚做完的新作品，用户让我跟你说一声！";
  const wire = realAttachmentWire({
    from: child.id,
    title: child.title,
    body,
    images: [
      { path: imageA, bytes: png.length },
      { path: imageB, bytes: png.length },
    ],
    file: { path: video, bytes: Buffer.byteLength("pipi delivery video fixture") },
  });

  try {
    const reloaded = await launch(
      [
        {
          role: "user",
          content: [{ type: "text", text: wire }, deliveryImageBlock(), deliveryImageBlock()],
          timestamp: 1,
        },
      ],
      [child],
    );
    await openPip(reloaded);
    await expectCleanAttachmentDelivery(reloaded, child.title, body, "kinetic-showreel.mp4");

    const live = await launch([], [child], "en-US", { "harness.deliveryEchoImages": "2" });
    await openPip(live);
    await live.waitFor("text:Hey, I'm Pip.");
    await live.waitFor("label:Message");
    await live.type("label:Message", "warm up");
    await live.submit("label:Message");
    await live.waitFor("text:Here is the plan.", { timeout: 10_000 });

    await live.paste("label:Message", { text: wire });
    await live.submit("label:Message");
    await expectCleanAttachmentDelivery(live, child.title, body, "kinetic-showreel.mp4");
  } finally {
    await fs.unlink(imageA).catch(() => undefined);
    await fs.unlink(imageB).catch(() => undefined);
    await fs.unlink(video).catch(() => undefined);
    await removeTree(tmp);
  }
}, 60000);

test("a preset-setup delivery renders as setup, without a dead external-open button", async () => {
  const body = envelope("external", "Preset setup", "Preset kickoff answer");
  const app = await launch([{ role: "user", content: body, timestamp: 1 }], []);
  await openPip(app);
  await app.waitFor("id:delivery-row");
  expect(app.count("text:Answer from Preset setup")).toBe(0);
  expect(app.count("text:Preset setup")).toBeGreaterThan(0);
  expect(app.count("label:Open Preset setup")).toBe(0);
});
