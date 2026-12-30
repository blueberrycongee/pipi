import * as fs from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { zoomCropPng } from "./dev/frames";

// Every desktop session (Super Agent, ordinary coding session, group chat,
// split panes, welcome Hero) shares one three-island Liquid Glass message bar:
// a 36pt `+` circle at the left, an 8pt-gapped 36pt center capsule (fixed 18pt
// radius, scrolling internally past ~144pt) holding text, adaptive engine/model
// pill, context meter and permission shield, and an 8pt-gapped 36pt trailing
// action zone (send / stop / side-by-side stop+send while working with draft).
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
type GlassEntry = { glassEffect?: string; backdropFilter?: string };
type ComposerGlass = GlassEntry & {
  islands?: {
    add?: GlassEntry;
    capsule?: GlassEntry;
    trailing?: GlassEntry;
  };
};

const MACOS_26_PLATFORM = {
  name: "macos",
  os: "macos",
  version: "26.1",
  idiom: "desktop",
  desktop: true,
  catalyst: false,
};

const launch = (
  colorScheme: Scheme,
  options: {
    locale?: string;
    wallpaper?: boolean;
    fontSizes?: { ui: number; reading: number; code: number };
    pace?: number;
    macos26?: boolean;
    resizeDebug?: boolean;
  } = {},
) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: options.locale ?? "en-US",
    colorScheme,
    clock: {},
    ...(options.macos26 ? { modules: { nsh: { platform: MACOS_26_PLATFORM } } } : {}),
    storage: {
      "harness.scenario": "history",
      "harness.history": HISTORY,
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme, ...(options.fontSizes ? { fontSizes: options.fontSizes } : {}) }),
      ...(options.wallpaper ? { "harness.wallpaper": "{}" } : {}),
      ...(options.pace ? { "harness.pace": String(options.pace) } : {}),
      ...(options.resizeDebug ? { "harness.resizeDebug": "1" } : {}),
    },
  });

function composerGlass(app: App): ComposerGlass {
  return (JSON.parse(app.storage()["harness.topGlass"] ?? "{}") as { composer?: ComposerGlass }).composer ?? {};
}

const centerY = (box: Box) => box.y + box.height / 2;
const topInset = (outer: Box, inner: Box) => inner.y - outer.y;
const bottomInset = (outer: Box, inner: Box) => outer.y + outer.height - (inner.y + inner.height);

async function openPersona(app: App) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-add");
  await app.waitFor("id:composer-input");
  await app.waitFor("id:persona-header");
  await app.waitFor("id:composer-caret", { timeout: 600 }).catch(() => undefined);
}

function barBoxes(app: App) {
  return {
    capsule: app.layout("id:composer-message-bar")!,
    add: app.layout("id:composer-add")!,
    input: app.layout("id:composer-input")!,
    engine: app.layout("id:composer-engine")!,
    permission: app.layout("id:composer-permission")!,
    send: app.layout("id:composer-send")!,
    caret: app.layout("id:composer-caret"),
  };
}

let drawn = true;
async function shot(app: App, path: string): Promise<Uint8Array | undefined> {
  if (!drawn) return undefined;
  try {
    await fs.mkdir(".nsh/shots", { recursive: true });
    return await app.screenshot(path);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    drawn = false;
    return undefined;
  }
}

async function saveLeftCrop(app: App, png: Uint8Array, name: string) {
  const root = decodeURIComponent(import.meta.url.replace(/^(?:file:\/\/|file:|asset:)/, "").replace(/\/[^/]+$/, ""));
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
  for (const box of [boxes.input, boxes.engine, boxes.permission, ...(placeholder ? [placeholder] : [])]) {
    expect(Math.abs(centerY(box) - center)).toBeLessThanOrEqual(1);
    expect(Math.abs(topInset(boxes.capsule, box) - bottomInset(boxes.capsule, box))).toBeLessThanOrEqual(1);
  }
  if (!drawn) expect(boxes.caret).toBeTruthy();
  if (boxes.caret) {
    expect(Math.abs(centerY(boxes.caret) - center)).toBeLessThanOrEqual(1);
    if (placeholder) expect(Math.abs(centerY(boxes.caret) - centerY(placeholder))).toBeLessThanOrEqual(1);
  }

  // Leading `+` and trailing action circle are independent 36×36 islands with 8pt gaps.
  expect(boxes.add.width).toBe(36);
  expect(boxes.add.height).toBe(36);
  expect(boxes.send.width).toBe(36);
  expect(boxes.send.height).toBe(36);
  expect(Math.abs((boxes.capsule.x - (boxes.add.x + boxes.add.width)) - 8)).toBeLessThanOrEqual(1);
  expect(Math.abs((boxes.send.x - (boxes.capsule.x + boxes.capsule.width)) - 8)).toBeLessThanOrEqual(1);

  // Bottom edges align across all three islands; at default 36pt capsule height, centers match too.
  const capsuleBottom = boxes.capsule.y + boxes.capsule.height;
  expect(Math.abs((boxes.add.y + boxes.add.height) - capsuleBottom)).toBeLessThanOrEqual(1);
  expect(Math.abs((boxes.send.y + boxes.send.height) - capsuleBottom)).toBeLessThanOrEqual(1);
  if (boxes.capsule.height <= 37) {
    expect(Math.abs(centerY(boxes.add) - center)).toBeLessThanOrEqual(1);
    expect(Math.abs(centerY(boxes.send) - center)).toBeLessThanOrEqual(1);
  }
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

test("macOS 26 keeps the three desktop message-bar islands on one regular glass material", async () => {
  const app = await launch("light", { macos26: true, resizeDebug: true }).catch((error) => {
    if (!(error instanceof Error) || !error.message.includes("`modules` is unsupported")) throw error;
    return launch("light", { resizeDebug: true });
  });
  await openPersona(app);
  await app.waitUntil(() => {
    const islands = composerGlass(app).islands;
    return islands?.add?.glassEffect === "regular" && islands?.capsule?.glassEffect === "regular" && islands?.trailing?.glassEffect === "regular";
  });

  const islands = composerGlass(app).islands;
  expect(islands?.add).toEqual({ glassEffect: "regular", backdropFilter: "blur(28px) saturate(180%)" });
  expect(islands?.capsule).toEqual(islands?.add);
  expect(islands?.trailing).toEqual(islands?.add);
  expect(app.viewStyle("id:composer-send")?.backgroundColor).not.toBe("#4361eeff");

  await app.type("id:composer-input", "hello");
  await app.waitUntil(() => app.viewStyle("id:composer-send")?.backgroundColor === "#4361eeff");
  expect(app.viewStyle("id:composer-send")?.backgroundColor).toBe("#4361eeff");
}, 120000);

test("the centered message bar holds in Chinese", async () => {
  const app = await launch("light", { locale: "zh-Hans-CN" });
  await openPersona(app);
  expectSingleLineGeometry(app);
  const empty = await shot(app, ".nsh/shots/message-bar-zh.png");
  if (empty) await saveLeftCrop(app, empty, "message-bar-zh");
  await app.compose("id:composer-input", "nihao");
  await app.wait(80);
  const ime = barBoxes(app);
  if (!drawn) expect(ime.caret).toBeTruthy();
  // Headless mode has no NSTextInputClient marked-text geometry; verify IME caret advance on real macOS when focused.
  if (drawn && ime.caret) expect(ime.caret.x).toBeGreaterThan(ime.input.x + 2);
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
  expect(stop.width).toBe(36);
  expect(stop.height).toBe(36);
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

  if (after.caret) {
    expect(after.caret.y).toBeGreaterThanOrEqual(after.input.y);
    expect(after.caret.y + after.caret.height).toBeLessThanOrEqual(after.input.y + after.input.height + 0.5);
  }
  expect(after.input.height).toBeGreaterThan(before.input.height);
  expect(Math.abs(topInset(after.capsule, after.input) - bottomInset(after.capsule, after.input))).toBeLessThanOrEqual(1);
  expect(Math.abs(bottomInset(after.capsule, after.permission) - bottomInset(before.capsule, before.permission))).toBeLessThanOrEqual(1);
  expect(Math.abs(after.permission.y - before.permission.y)).toBeLessThanOrEqual(1);
  // Both outer 36×36 islands stay pinned to the bottom edge with 8pt gaps as the center capsule grows.
  const capsuleBottom = after.capsule.y + after.capsule.height;
  for (const key of ["add", "send"] as const) {
    expect(Math.abs(after[key].y - before[key].y)).toBeLessThanOrEqual(1);
    expect(Math.abs((after[key].y + after[key].height) - capsuleBottom)).toBeLessThanOrEqual(1);
  }
  expect(Math.abs((after.capsule.x - (after.add.x + after.add.width)) - 8)).toBeLessThanOrEqual(1);
  expect(Math.abs((after.send.x - (after.capsule.x + after.capsule.width)) - 8)).toBeLessThanOrEqual(1);

  const capsuleRight = after.capsule.x + after.capsule.width;
  const permRight = after.permission.x + after.permission.width;
  const permBottom = after.permission.y + after.permission.height;
  expect(capsuleRight - permRight).toBeGreaterThanOrEqual(4);
  expect(capsuleBottom - permBottom).toBeGreaterThanOrEqual(4);
  await shot(app, ".nsh/shots/message-bar-multiline.png");
}, 120000);

test("wide idle shows engine icon + short model name, and collapses to 24x24 icon on first character", async () => {
  const app = await launch("light");
  await app.waitFor("id:composer-message-bar");
  await app.waitFor("id:composer-engine-label");
  await app.waitFor("id:composer-caret", { timeout: 600 }).catch(() => undefined);
  expectSingleLineGeometry(app);
  expect(app.count("id:composer-engine >> text:Sonnet 4.5")).toBe(1);
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi · Claude Sonnet 4.5");
  await shot(app, ".nsh/shots/unified-wide-idle.png");

  // First character typed immediately collapses the model short name to a 24x24 icon circle.
  await app.type("id:composer-input", "H");
  await app.waitUntil(() => app.count("id:composer-engine-label") === 0);
  const collapsed = app.layout("id:composer-engine")!;
  expect(collapsed.width).toBe(24);
  expect(collapsed.height).toBe(24);
  await shot(app, ".nsh/shots/unified-typing-collapsed.png");

  // Opening the engine trigger reveals the unified PersonaRunPanel with left icon rail.
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.waitFor("id:composer-run-engine-rail");
  await shot(app, ".nsh/shots/unified-engine-panel.png");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
}, 120000);

test("running with a draft expands side-by-side Stop and Send circles with a 6px gap", async () => {
  const app = await launch("light", { pace: 150 });
  await app.waitFor("id:composer-message-bar");
  await app.type("id:composer-input", "make a plan in steps");
  await app.submit("id:composer-input");
  await app.waitFor("id:composer-stop", { timeout: 10000 });
  expect(app.count("id:composer-send")).toBe(0);

  await app.type("id:composer-input", "queue this follow-up");
  await app.waitFor("id:composer-send");
  await app.waitFor("id:composer-stop");
  const stop = app.layout("id:composer-stop")!;
  const send = app.layout("id:composer-send")!;
  const capsule = app.layout("id:composer-message-bar")!;
  expect(stop.width).toBe(36);
  expect(stop.height).toBe(36);
  expect(send.width).toBe(36);
  expect(send.height).toBe(36);
  expect(Math.abs((send.x - (stop.x + stop.width)) - 6)).toBeLessThanOrEqual(1);
  expect(Math.abs((stop.y + stop.height) - (capsule.y + capsule.height))).toBeLessThanOrEqual(1);
  expect(Math.abs((send.y + send.height) - (capsule.y + capsule.height))).toBeLessThanOrEqual(1);
  await shot(app, ".nsh/shots/unified-working-dual.png");
}, 120000);

test("coding and Super Agent sessions share 0px height jump, and narrow columns degrade progressively with >= 140px input", async () => {
  const app = await launch("light");
  await app.waitFor("id:composer-message-bar");
  await app.waitFor("id:composer-add");
  expect(app.shows("id:composer-attach")).toBe(false);
  expect(app.count("id:agent-chip")).toBe(0);

  // Measure coding session bar height and bottom position.
  const codingBar = app.layout("id:composer-message-bar")!;
  const codingDocked = app.layout("id:composer-docked")!;

  // Switch to Super Agent (Pip): 0px height jump.
  await openPersona(app);
  const personaBar = app.layout("id:composer-message-bar")!;
  const personaDocked = app.layout("id:composer-docked")!;
  expect(Math.abs(codingBar.height - personaBar.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(codingDocked.height - personaDocked.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((codingBar.y + codingBar.height) - (personaBar.y + personaBar.height))).toBeLessThanOrEqual(0.5);

  // Left `+` opens the unified lightweight attachment menu.
  await app.press("id:composer-add");
  await app.waitFor("id:attach-file");
  await app.waitFor("id:attach-image");
  await app.waitFor("id:attach-doc");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:attach-file") === 0);

  // Narrow viewport (< 520px column) collapses model short name while keeping input >= 140px and height unchanged.
  await app.setViewport(480, 780);
  await app.waitUntil(() => app.count("id:composer-engine-label") === 0);
  const narrowBar = app.layout("id:composer-message-bar")!;
  const narrowInput = app.layout("id:composer-input")!;
  expect(Math.abs(narrowBar.height - codingBar.height)).toBeLessThanOrEqual(0.5);
  expect(narrowInput.width).toBeGreaterThanOrEqual(140);

  // Ultra-narrow viewport (< 400px column) hides context meter, keeps engine icon + permission, and keeps input >= 140px.
  await app.setViewport(360, 780);
  await app.wait(120);
  const ultraBar = app.layout("id:composer-message-bar")!;
  const ultraInput = app.layout("id:composer-input")!;
  expect(app.count("id:composer-context")).toBe(0);
  expect(app.count("id:composer-engine")).toBe(1);
  expect(app.count("id:composer-permission")).toBe(1);
  expect(Math.abs(ultraBar.height - codingBar.height)).toBeLessThanOrEqual(0.5);
  expect(ultraInput.width).toBeGreaterThanOrEqual(140);
}, 120000);
