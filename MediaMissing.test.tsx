// Missing local media in a Personal Agent `present_files` gallery: the native
// macOS layout must keep every fallback card, the gallery, Pip's avatar, and
// the next message apart.
//
//   nsh test MediaMissing.test.tsx --target macos
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

type Box = NonNullable<ReturnType<App["layout"]>>;
type GalleryEntry = { path: string; kind?: string };

function historyWithGallery(entries: readonly GalleryEntry[]) {
  const files = entries.map(({ path }) => ({ path }));
  const items = entries.map(({ path, kind }, index) => ({
    path,
    kind: kind ?? "image",
    title: path.split("/").pop() ?? `missing-${index + 1}.png`,
  }));
  const details = { pipiMedia: true, title: "Generated deliverables", items };
  return [
    { role: "user", content: "show the generated images", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_media", name: "present_files", arguments: { title: "Generated deliverables", files } }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "call_media",
      toolName: "present_files",
      content: [{ type: "text", text: JSON.stringify(details) }],
      details,
      isError: false,
      timestamp: 3,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "The generated files are below." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "stop",
      timestamp: 4,
    },
    { role: "user", content: "follow-up after gallery", timestamp: 5 },
    {
      role: "assistant",
      content: [{ type: "text", text: "Follow-up answer." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "stop",
      timestamp: 6,
    },
  ];
}

async function openPipWithGallery(entries: readonly GalleryEntry[]) {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    colorScheme: "dark",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(historyWithGallery(entries)),
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Generated deliverables");
  return app;
}

function layouts(app: App, selector: string): Box[] {
  return Array.from({ length: app.count(selector) }, (_, index) => app.layout(`${selector} >> nth=${index}`)).filter(
    (box): box is Box => Boolean(box),
  );
}

function overlap(a: Box, b: Box): boolean {
  const eps = 0.5;
  return a.x + eps < b.x + b.width && b.x + eps < a.x + a.width && a.y + eps < b.y + b.height && b.y + eps < a.y + a.height;
}

function expectMediaGeometry(app: App, expectedFiles: number, expectedImages = 0) {
  const fileCards = layouts(app, "id:media-file-card");
  const imageCards = layouts(app, "id:media-image-card");
  expect(fileCards.length).toBe(expectedFiles);
  expect(imageCards.length).toBe(expectedImages);
  const gallery = app.layout("id:media-gallery");
  const followUp = app.layout("label:Conversation >> text:follow-up after gallery");
  const followUpBubble = app.layout("id:pip-sms-bubble >> nth=0");
  expect(app.count("id:pip-message-avatar")).toBe(0);
  expect(gallery).not.toBeNull();
  expect(followUp).not.toBeNull();
  expect(followUpBubble).not.toBeNull();
  if (!gallery || !followUp || !followUpBubble || fileCards.length !== expectedFiles || imageCards.length !== expectedImages) return;

  for (const card of fileCards) expect(card.width).toBeGreaterThanOrEqual(320);
  for (const card of [...fileCards, ...imageCards]) expect(card.height).toBeGreaterThan(0);

  const orderedFiles = [...fileCards].sort((a, b) => a.y - b.y);
  for (let index = 1; index < orderedFiles.length; index++) {
    const before = orderedFiles[index - 1];
    const after = orderedFiles[index];
    expect(after.y).toBeGreaterThanOrEqual(before.y + before.height - 0.5);
  }

  const media = [...fileCards, ...imageCards];
  for (let left = 0; left < media.length; left++) {
    for (let right = left + 1; right < media.length; right++) {
      expect(overlap(media[left], media[right])).toBe(false);
    }
  }

  if (fileCards.length && imageCards.length) {
    const imageBottom = Math.max(...imageCards.map((card) => card.y + card.height));
    for (const card of fileCards) expect(card.y).toBeGreaterThanOrEqual(imageBottom - 0.5);
  }

  const mediaBottom = Math.max(...media.map((card) => card.y + card.height));
  const galleryBottom = gallery.y + gallery.height;
  expect(Math.abs(gallery.x - followUpBubble.x)).toBeLessThanOrEqual(1);
  expect(galleryBottom).toBeGreaterThanOrEqual(mediaBottom - 0.5);
  expect(followUp.y).toBeGreaterThanOrEqual(mediaBottom - 0.5);
  for (const card of media) expect(card.clipped).toBe(false);
}

async function cleanTmp(tmpDir: string, files: readonly string[] = []) {
  for (const file of files) await fs.unlink(file).catch(() => undefined);
  await removeTree(tmpDir);
}

test("one missing present_files image never overlaps the next Personal Agent message", async () => {
  const tmpDir = tempDir("pipi-missing-media-one");
  await fs.mkdir(tmpDir, { recursive: true });
  const missing = `${tmpDir}/missing-1.png`;

  try {
    const app = await openPipWithGallery([{ path: missing }]);
    await app.waitUntil(() => app.count("id:media-file-card") === 1);
    await app.waitFor("text:follow-up after gallery");
    await app.wait(700);
    expectMediaGeometry(app, 1);
  } finally {
    await cleanTmp(tmpDir);
  }
}, 120000);

test("five missing present_files images never overlap the next Personal Agent message", async () => {
  const tmpDir = tempDir("pipi-missing-media-five");
  await fs.mkdir(tmpDir, { recursive: true });
  const missing = Array.from({ length: 5 }, (_, index) => `${tmpDir}/missing-${index + 1}.png`);

  try {
    const app = await openPipWithGallery(missing.map((path) => ({ path })));
    await app.waitUntil(() => app.count("id:media-file-card") === 5);
    await app.waitFor("text:follow-up after gallery");
    await app.wait(700);
    await fs.mkdir(".nsh/shots", { recursive: true });
    await app.screenshot(".nsh/shots/missing-media-fixed.png");
    expectMediaGeometry(app, 5);
  } finally {
    await cleanTmp(tmpDir);
  }
}, 120000);

test("missing present_files video and audio never overlap the next Personal Agent message", async () => {
  const tmpDir = tempDir("pipi-missing-media-av");
  await fs.mkdir(tmpDir, { recursive: true });
  const entries = [
    { path: `${tmpDir}/missing-video.mp4`, kind: "video" },
    { path: `${tmpDir}/missing-audio.mp3`, kind: "audio" },
  ];

  try {
    const app = await openPipWithGallery(entries);
    await app.waitUntil(() => app.count("id:media-file-card") === 2);
    await app.waitFor("text:follow-up after gallery");
    await app.wait(700);
    expectMediaGeometry(app, 2);
  } finally {
    await cleanTmp(tmpDir);
  }
}, 120000);

test("mixed present_files keeps real image tiles and missing image cards apart", async () => {
  const tmpDir = tempDir("pipi-missing-media-mixed");
  await fs.mkdir(tmpDir, { recursive: true });
  const real = [`${tmpDir}/real-1.png`, `${tmpDir}/real-2.png`];
  for (const file of real) await fs.writeFile(file, tinyPng);
  const missing = Array.from({ length: 3 }, (_, index) => `${tmpDir}/missing-${index + 1}.png`);
  const entries = [
    { path: real[0] },
    { path: missing[0] },
    { path: real[1] },
    { path: missing[1] },
    { path: missing[2] },
  ];

  try {
    const app = await openPipWithGallery(entries);
    await app.waitUntil(() => app.count("id:media-file-card") === 3 && app.count("id:media-image-card") === 2);
    await app.waitFor("text:follow-up after gallery");
    await app.wait(700);
    expectMediaGeometry(app, 3, 2);
  } finally {
    await cleanTmp(tmpDir, real);
  }
}, 120000);
