import * as fs from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { decodeLumGridAsync, lum, zoomCropPng } from "./dev/frames";

// The personal agent's composer is a message bar: one capsule, a round `+` at
// its left, the words between, the send at its right. The engine, the model and
// how deep it thinks live on the avatar over the conversation.
//
//   nsh test MessageBarLook.test.tsx --target macos

const HISTORY = JSON.stringify([
  { role: "user", content: "Peel the grape.", timestamp: 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: "Peeled. It was a grape all the way down." }],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
]);

type Box = { x: number; y: number; width: number; height: number };
type Scheme = "light" | "dark";

const launch = (
  colorScheme: Scheme,
  options: {
    locale?: string;
    wallpaper?: boolean;
    fontSizes?: { ui: number; reading: number; code: number };
    pace?: number;
  } = {},
) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: options.locale ?? "en-US",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": "history",
      "harness.history": HISTORY,
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme, ...(options.fontSizes ? { fontSizes: options.fontSizes } : {}) }),
      ...(options.wallpaper ? { "harness.wallpaper": "{}" } : {}),
      ...(options.pace ? { "harness.pace": String(options.pace) } : {}),
    },
  });

const centerY = (box: Box) => box.y + box.height / 2;
const topInset = (outer: Box, inner: Box) => inner.y - outer.y;
const bottomInset = (outer: Box, inner: Box) => outer.y + outer.height - (inner.y + inner.height);

async function openPersona(app: App) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-add");
  await app.waitFor("id:composer-input");
  await app.waitFor("id:composer-caret");
}

function barBoxes(app: App) {
  return {
    capsule: app.layout("id:composer-message-bar")!,
    add: app.layout("id:composer-add")!,
    input: app.layout("id:composer-input")!,
    permission: app.layout("id:composer-permission")!,
    send: app.layout("id:composer-send")!,
    caret: app.layout("id:composer-caret"),
  };
}

let drawn = true;
async function shot(app: App, path: string): Promise<Uint8Array | undefined> {
  if (!drawn) return undefined;
  try {
    return await app.screenshot(path);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    drawn = false;
    return undefined;
  }
}

async function saveLeftCrop(app: App, png: Uint8Array, name: string) {
  const root = decodeURIComponent(import.meta.url.replace(/^asset:/, "").replace(/\/[^/]+$/, ""));
  const { capsule } = barBoxes(app);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const scale = view.getUint32(16) / 1180;
  const crop = await zoomCropPng(
    png,
    {
      x: (capsule.x - 8) * scale,
      y: (capsule.y - 8) * scale,
      width: Math.min(380, capsule.width * 0.55) * scale,
      height: (capsule.height + 16) * scale,
    },
    4,
  );
  await fs.mkdir(`${root}/.nsh/shots`, { recursive: true });
  await fs.writeFile(`${root}/.nsh/shots/${name}-left.png`, crop);
}

function expectSingleLineGeometry(app: App) {
  const boxes = barBoxes(app);
  const placeholder = app.layout("id:composer-placeholder");
  const center = centerY(boxes.capsule);
  for (const box of [boxes.add, boxes.input, boxes.permission, boxes.send, ...(placeholder ? [placeholder] : [])]) {
    expect(Math.abs(centerY(box) - center)).toBeLessThanOrEqual(1);
    expect(Math.abs(topInset(boxes.capsule, box) - bottomInset(boxes.capsule, box))).toBeLessThanOrEqual(1);
  }
  expect(boxes.caret).toBeTruthy();
  expect(Math.abs(centerY(boxes.caret!) - center)).toBeLessThanOrEqual(1);
  if (placeholder) expect(Math.abs(centerY(boxes.caret!) - centerY(placeholder))).toBeLessThanOrEqual(1);
  expect(boxes.send.width).toBe(28);
  expect(boxes.send.height).toBe(28);
  const actionInset = boxes.capsule.height / 2 - 14;
  expect(Math.abs(boxes.add.x - boxes.capsule.x - actionInset)).toBeLessThanOrEqual(1);
  expect(Math.abs(boxes.capsule.x + boxes.capsule.width - (boxes.send.x + boxes.send.width) - actionInset)).toBeLessThanOrEqual(1);
  return boxes;
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`the personal agent writes into a centered message bar ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await openPersona(app);
    expectSingleLineGeometry(app);
    const png = await shot(app, `.nsh/shots/message-bar-${colorScheme}.png`);
    if (png) await saveLeftCrop(app, png, `message-bar-${colorScheme}`);
  }, 120000);
}

test("the centered message bar holds in Chinese", async () => {
  const app = await launch("light", { locale: "zh-Hans-CN" });
  await openPersona(app);
  expectSingleLineGeometry(app);
  const empty = await shot(app, ".nsh/shots/message-bar-zh.png");
  if (empty) await saveLeftCrop(app, empty, "message-bar-zh");
  await app.compose("id:composer-input", "nihao");
  await app.wait(80);
  const ime = barBoxes(app);
  expect(ime.caret).toBeTruthy();
  expect(ime.caret!.x).toBeGreaterThan(ime.input.x + 2);
  expectSingleLineGeometry(app);
  const marked = await shot(app, ".nsh/shots/message-bar-zh-ime.png");
  if (marked) await saveLeftCrop(app, marked, "message-bar-zh-ime");
  await app.compose("id:composer-input", "");
  await app.type("id:composer-input", "你好，Pip");
  await app.wait(80);
  expectSingleLineGeometry(app);
  const typed = await shot(app, ".nsh/shots/message-bar-zh-text-light.png");
  if (typed) await saveLeftCrop(app, typed, "message-bar-zh-text");
}, 120000);

test("the centered message bar holds Chinese text in dark", async () => {
  const app = await launch("dark", { locale: "zh-Hans-CN" });
  await openPersona(app);
  await app.type("id:composer-input", "你好，Pip");
  await app.wait(80);
  expectSingleLineGeometry(app);
  const png = await shot(app, ".nsh/shots/message-bar-zh-text-dark.png");
  if (png) await saveLeftCrop(app, png, "message-bar-zh-text-dark");
}, 120000);

test("the stop circle takes the send circle's exact seat", async () => {
  const app = await launch("light", { pace: 150 });
  await openPersona(app);
  const send = expectSingleLineGeometry(app).send;
  await app.type("id:composer-input", "make a plan in steps");
  await app.submit("id:composer-input");
  await app.waitFor("id:composer-stop", { timeout: 10000 });
  const stop = app.layout("id:composer-stop")!;
  expect(stop.width).toBe(28);
  expect(stop.height).toBe(28);
  expect(Math.abs(stop.x - send.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stop.y - send.y)).toBeLessThanOrEqual(1);
  await shot(app, ".nsh/shots/message-bar-stop.png");
}, 120000);

test("the centered message bar holds over a wallpaper", async () => {
  const app = await launch("dark", { wallpaper: true });
  await openPersona(app);
  expectSingleLineGeometry(app);
  await shot(app, ".nsh/shots/message-bar-wallpaper.png");
}, 120000);

test("the message bar centers across interface and reading type sizes", async () => {
  for (const [ui, reading] of [
    [11, 12],
    [13, 22],
    [16, 14],
    [16, 22],
  ] as const) {
    const app = await launch("light", { fontSizes: { ui, reading, code: 11 } });
    await openPersona(app);
    expectSingleLineGeometry(app);
    await shot(app, `.nsh/shots/message-bar-font-ui${ui}-read${reading}.png`);
  }
}, 120000);

test("a longer draft grows the bar, the + and the send stay on its last line", async () => {
  const app = await launch("light");
  await openPersona(app);
  const before = expectSingleLineGeometry(app);

  await app.paste("id:composer-input", { text: "first line\nsecond line\nthird line\nfourth line\nfifth line\nsixth line\nseventh line\neighth line\nninth line\ntenth line\neleventh line\ntwelfth line\nthirteenth line\nfourteenth line\nfifteenth line" });
  await app.waitUntil(() => (app.layout("id:composer-input")?.height ?? 0) > before.input.height + 20);
  await app.wait(80);
  const after = barBoxes(app);

  expect(after.caret).toBeTruthy();
  expect(after.caret!.y).toBeGreaterThanOrEqual(after.input.y);
  expect(after.caret!.y + after.caret!.height).toBeLessThanOrEqual(after.input.y + after.input.height + 0.5);
  expect(after.input.height).toBeGreaterThan(before.input.height);
  expect(Math.abs(topInset(after.capsule, after.input) - bottomInset(after.capsule, after.input))).toBeLessThanOrEqual(1);
  for (const key of ["add", "permission", "send"] as const) {
    expect(Math.abs(bottomInset(after.capsule, after[key]) - bottomInset(before.capsule, before[key]))).toBeLessThanOrEqual(1);
    expect(Math.abs(after[key].y - before[key].y)).toBeLessThanOrEqual(1);
  }

  const radius = Math.round(before.input.height / 2 + 8);
  const capsuleRight = after.capsule.x + after.capsule.width;
  const capsuleBottom = after.capsule.y + after.capsule.height;
  const sendRight = after.send.x + after.send.width;
  const sendBottom = after.send.y + after.send.height;
  const cornerX = capsuleRight - radius;
  const cornerY = capsuleBottom - radius;
  const cornerClearance = radius - Math.hypot(Math.max(0, sendRight - cornerX), Math.max(0, sendBottom - cornerY));
  expect(capsuleRight - sendRight).toBeGreaterThanOrEqual(1);
  expect(capsuleBottom - sendBottom).toBeGreaterThanOrEqual(1);
  expect(cornerClearance).toBeGreaterThanOrEqual(1);
  const png = await shot(app, ".nsh/shots/message-bar-multiline.png");
  if (png) {
    const grid = await decodeLumGridAsync(png, 2);
    const scale = (grid.width * grid.step) / 1180;
    const probeX = Math.round(((capsuleRight - 10) * scale) / grid.step);
    const insideY = Math.round(((capsuleBottom - 8) * scale) / grid.step);
    const outsideY = Math.round(((capsuleBottom - 4) * scale) / grid.step);
    expect(lum(grid, probeX, insideY)).toBeGreaterThan(248);
    expect(lum(grid, probeX, outsideY)).toBeLessThan(245);
  }
}, 120000);

test("the identity, not the message bar, carries the engine and the model", async () => {
  const app = await launch("light");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-actions-button");
  await app.press("id:persona-actions-button");
  await app.waitUntil(() => Boolean(app.menu()));
  expect(app.menu()?.map((item: { label: string }) => item.label)).toContain("Model > Claude Sonnet 4.5");
  await app.chooseMenuItem("Model > GPT-5.1");
  await app.press("id:persona-actions-button");
  await app.waitUntil(() => Boolean(app.menu()?.some((item: { label: string; checked?: boolean | null }) => item.label === "Model > GPT-5.1" && item.checked)));
  await app.closeMenu();

  // Not one chip is left on the composer.
  expect(app.shows("id:agent-chip")).toBe(false);
  expect(app.count("text:Claude Sonnet 4.5")).toBe(0);
}, 120000);

test("a coding session keeps its toolbar of chips and its paperclip", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "history", "harness.history": HISTORY },
  });
  await app.waitFor("id:agent-chip");
  expect(app.shows("id:composer-add")).toBe(false);
});
