// The zoom layer's image viewer on its stage (`dev/ZoomStage.tsx`): the wheel
// and a pinch zoom at the pointer, a drag pans, a double press dives to the
// picture's own pixels and back, the pill steps and resets, the keys play.
// What the harness cannot drive (wheel, pinch) is the same `applyZoom` the
// buttons and double presses take.
//
//   nsh test ZoomImage.test.tsx --target macos   # writes .nsh/shots/zoomimg-*.png
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);
import type { App } from "nsh/test";
import zlib from "zlib";

let drawn = true;
async function shot(app: App, name: string) {
  if (!drawn) return;
  await app.wait(350);
  try {
    await app.screenshot(`.nsh/shots/${name}.png`);
  } catch {
    drawn = false;
  }
}

function pngChunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crcBuf = Buffer.alloc(4);
  let c = 0xffffffff;
  for (const byte of body) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, body, crcBuf]);
}

function pngEncode(width: number, height: number, raw: Buffer, level = 6) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function solidPng(width: number, height: number, r: number, g: number, b: number) {
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y++) {
    const row = y * rowLen;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  return pngEncode(width, height, raw, 9);
}

function solidPngDataUri(width: number, height: number, r: number, g: number, b: number) {
  return `data:image/png;base64,${solidPng(width, height, r, g, b).toString("base64")}`;
}

// The headless engine types into inputs and menu shortcuts but never plain keys
// into views; the desktop targets do. Probed once at the open — the probe itself
// is the keyboard-at-open check where keys play.
let keysWork: boolean | undefined;
async function keysPlayAtOpen(app: App): Promise<boolean> {
  if (keysWork !== undefined) return keysWork;
  await app.keyboard.press("plus");
  await app.wait(250);
  keysWork = app.texts().includes("70%");
  if (keysWork) {
    await app.keyboard.press("0");
    await app.waitFor("text:50%");
  }
  return keysWork;
}

const PATTERN = "/tmp/pipi-zoom-pattern.png";

/** A 1200×800 test pattern: colored corners, a center cross, text-like bars, a grid. */
async function writePattern() {
  const W = 1200;
  const H = 800;
  const raw = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 4);
    raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const px = row + 1 + x * 4;
      let r = 245;
      let g = 245;
      let b = 245;
      if (x % 100 < 2 || y % 100 < 2) {
        r = 180;
        g = 180;
        b = 200;
      }
      if (x < 60 && y < 60) {
        r = 220;
        g = 40;
        b = 40;
      }
      if (x >= W - 60 && y < 60) {
        r = 40;
        g = 180;
        b = 40;
      }
      if (x < 60 && y >= H - 60) {
        r = 40;
        g = 80;
        b = 220;
      }
      if (x >= W - 60 && y >= H - 60) {
        r = 230;
        g = 200;
        b = 30;
      }
      if (Math.abs(x - W / 2) < 3 || Math.abs(y - H / 2) < 3) {
        r = 20;
        g = 20;
        b = 20;
      }
      if (y > 350 && y < 360 && x > 400 && x < 800) {
        r = 60;
        g = 60;
        b = 60;
      }
      if (y > 380 && y < 386 && x > 400 && x < 720) {
        r = 60;
        g = 60;
        b = 60;
      }
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  await fs.writeFile(PATTERN, pngEncode(W, H, raw, 0));
}

test("the viewer zooms, pans and resets", async () => {
  await writePattern();
  const app = await open("./dev/ZoomStage.tsx", { width: 800, height: 600, platform: "macos", colorScheme: "light", locale: "en-US" });
  await app.waitFor("id:zoom-image-viewport");

  // At the fit the readout is the absolute scale: 600/1200 → 50%. And the keys
  // play from the moment the layer opens, no click first — the viewport takes
  // the focus as it mounts (where the engine types into views at all).
  await app.waitFor("text:50%");
  const keys = await keysPlayAtOpen(app);
  await shot(app, "zoomimg-fit");

  // The pill's plus steps in (×1.4 → 70%), and again (×1.96 → 98%), and a
  // third time snaps onto the picture's own pixels (2× the fit → exactly 100%).
  await app.press("label:Zoom in");
  await app.waitFor("text:70%");
  await app.press("label:Zoom in");
  await app.waitFor("text:98%");
  await app.press("label:Zoom in");
  await app.waitFor("text:100%");
  await shot(app, "zoomimg-stepped");

  // Minus steps back out — off the snapped peak the way down is its own
  // (2 ÷ 1.4, never retracing the way up); the reset lands on the fit in one press.
  await app.press("label:Zoom out");
  await app.waitFor("text:71%");
  await app.press("label:Reset zoom");
  await app.waitFor("text:50%");

  // A double press on the top-left corner dives to the picture's pixels
  // (naturalScale 2 → 100%), the corner staying where it was pressed.
  await app.press("id:zoom-image-viewport", { position: { x: 60, y: 60 } });
  await app.press("id:zoom-image-viewport", { position: { x: 60, y: 60 } });
  await app.waitFor("text:100%");
  await shot(app, "zoomimg-dove-corner");

  // A double press again returns to the fit.
  await app.press("id:zoom-image-viewport", { position: { x: 300, y: 200 } });
  await app.press("id:zoom-image-viewport", { position: { x: 300, y: 200 } });
  await app.waitFor("text:50%");
  await shot(app, "zoomimg-back-fit");

  // Zoomed in, a drag pans and never double-fires the press toggle.
  await app.press("label:Zoom in");
  await app.waitFor("text:70%");
  await app.drag("id:zoom-image-viewport", { x: -120, y: -80 });
  await app.wait(200);
  // The drag is no double press: the scale did not toggle.
  expect(app.texts()).toContain("70%");
  await shot(app, "zoomimg-panned");

  // The keys play too: "+" in, the arrows pan (the scale unchanged), "0" back to the fit.
  if (keys) {
    await app.keyboard.press("plus");
    await app.waitFor("text:98%");
    await app.keyboard.press("ArrowLeft");
    await app.keyboard.press("ArrowUp");
    await app.wait(200);
    expect(app.texts()).toContain("98%");
    await shot(app, "zoomimg-keys-panned");
    await app.keyboard.press("0");
    await app.waitFor("text:50%");
  }
}, 60000);

function zoomPercentText(app: App): number {
  const text = app.texts().find((entry) => /^\d+%$/.test(entry));
  expect(text).not.toBe(undefined);
  return Number(text!.slice(0, -1));
}

test("a resize after an animated zoom reclamps the stage instead of keeping the stale pose", async () => {
  const wide = solidPngDataUri(2400, 800, 42, 98, 160);
  const app = await open("./Harness.tsx", {
    width: 800,
    height: 600,
    platform: "macos",
    locale: "en-US",
    colorScheme: "dark",
    storage: {
      "harness.scenario": "welcome",
      "harness.reply": `![Wide](${wide})`,
    },
  });
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "show the wide image");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:media-image-card") === 1);
  await app.press("label:Wide");
  await app.waitFor("label:Close preview");

  const fit = zoomPercentText(app);
  for (let i = 0; i < 5; i++) await app.press("label:Zoom in");
  const zoomed = zoomPercentText(app);
  expect(zoomed).toBeGreaterThan(fit);

  await app.setViewport(1200, 900);
  await app.wait(80);
  const resized = zoomPercentText(app);
  expect(resized).not.toBe(zoomed);
  expect(resized).toBeGreaterThan(zoomed);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Close preview") === 0);
}, 60000);

test("a gallery switch to an unknown-size photo never flashes the fallback frame", async () => {
  const known = solidPngDataUri(1200, 800, 180, 70, 60);
  const unknownDir = tempDir("pipi-zoom-unknown");
  await fs.mkdir(unknownDir, { recursive: true });
  const unknownPath = `${unknownDir}/unknown.png`;
  await fs.writeFile(unknownPath, solidPng(900, 1400, 40, 120, 210));
  const app = await open("./Harness.tsx", {
    width: 900,
    height: 700,
    platform: "macos",
    locale: "en-US",
    colorScheme: "dark",
    storage: {
      "harness.scenario": "welcome",
      "harness.reply": `![Known](${known}) ![Unknown](${unknownPath})`,
    },
  });
  try {
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "show the pair");
    await app.submit("label:Message");
    await app.waitUntil(() => app.count("id:media-image-card") === 2);
    await app.press("label:Known");
    await app.waitFor("label:Close preview");
    await app.waitFor("text:1 / 2");
    expect(app.viewStyle("id:zoom-image-frame")?.opacity).toBe(1);

    await app.press("label:Next image");
    await app.waitFor("text:2 / 2");
    expect(app.viewStyle("id:zoom-image-frame")?.opacity).toBe(0);

    await app.press("label:Previous image");
    await app.waitFor("text:1 / 2");
    expect(app.viewStyle("id:zoom-image-frame")?.opacity).toBe(1);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Close preview") === 0);
  } finally {
    await fs.unlink(unknownPath).catch(() => undefined);
  }
}, 60000);

test("leaving the viewport releases a pan drag outside it", async () => {
  await writePattern();
  const app = await open("./dev/ZoomStage.tsx", { width: 800, height: 600, platform: "macos", colorScheme: "light", locale: "en-US" });
  await app.waitFor("id:zoom-image-viewport");
  await app.waitFor("text:50%");

  await app.dragAndHold("id:zoom-image-viewport", { x: 350, y: 0 });
  await app.drop();
  await app.wait(300);
  await app.hover("id:zoom-image-viewport");
  await app.press("id:zoom-image-viewport", { position: { x: 60, y: 60 } });
  await app.press("id:zoom-image-viewport", { position: { x: 60, y: 60 } });
  await app.waitFor("text:100%");
}, 30000);

test("the stage lightbox centers single and gallery photos strictly at window center and dismisses only outside the image", async () => {
  const W = 1180;
  const H = 780;
  const photo1 = solidPngDataUri(1600, 1000, 56, 122, 210);
  const photo2 = solidPngDataUri(900, 1200, 214, 112, 64);

  // 1. Single-photo lightbox: centered strictly at (W/2, H/2) without colliding with top/bottom HUD.
  const single = await open("./Harness.tsx", {
    width: W,
    height: H,
    platform: "macos",
    locale: "en-US",
    colorScheme: "light",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.reply": `![Hero](${photo1})`,
    },
  });
  await single.waitFor("text:What are we building?");
  await single.type("label:Message", "show one");
  await single.submit("label:Message");
  await single.waitUntil(() => single.count("id:media-image-card") === 1);
  await single.press("label:Hero");
  await single.waitFor("id:zoom-image-frame");

  const singleVp = single.layout("id:zoom-image-viewport")!;
  expect(singleVp.x).toBe(0);
  expect(singleVp.y).toBe(0);
  expect(singleVp.width).toBe(W);
  expect(singleVp.height).toBe(H);

  const singleFrame = single.layout("id:zoom-image-frame")!;
  const singleCenterX = singleFrame.x + singleFrame.width / 2;
  const singleCenterY = singleFrame.y + singleFrame.height / 2;
  expect(Math.abs(singleCenterX - W / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(singleCenterY - H / 2)).toBeLessThanOrEqual(2);

  const topbar = single.layout("id:zoom-stage-topbar")!;
  const bottomPill = single.layout("id:zoom-controls")!;
  expect(topbar.height).toBe(48);
  expect(singleFrame.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
  expect(singleFrame.y + singleFrame.height).toBeLessThanOrEqual(bottomPill.y);

  // Clicking inside the image must NOT close the lightbox; double-clicking toggles 100% zoom.
  const fitPct = zoomPercentText(single);
  await single.press("id:zoom-image-viewport", { position: { x: W / 2, y: H / 2 } });
  await single.wait(60);
  expect(single.count("id:zoom-image-frame")).toBe(1);
  await single.press("id:zoom-image-viewport", { position: { x: W / 2, y: H / 2 } });
  await single.waitUntil(() => zoomPercentText(single) > fitPct);

  // Reset back to fit and click empty dark scrim outside the image rect to close.
  await single.press("label:Reset zoom");
  await single.waitUntil(() => zoomPercentText(single) === fitPct);
  await single.press("id:zoom-image-viewport", { position: { x: 20, y: H / 2 } });
  await single.waitUntil(() => single.count("id:zoom-image-frame") === 0);

  // 2. Multi-image gallery lightbox: identical winH/2 centering (no stacked footer shift) + aligned bottom-right zoom pill.
  const gallery = await open("./Harness.tsx", {
    width: W,
    height: H,
    platform: "macos",
    locale: "en-US",
    colorScheme: "dark",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.reply": `![Landscape](${photo1}) ![Portrait](${photo2})`,
    },
  });
  await gallery.waitFor("text:What are we building?");
  await gallery.type("label:Message", "show gallery");
  await gallery.submit("label:Message");
  await gallery.waitUntil(() => gallery.count("id:media-image-card") === 2);
  await gallery.press("label:Landscape");
  await gallery.waitFor("id:zoom-image-frame");
  await gallery.waitFor("text:1 / 2");

  const galleryFrame = gallery.layout("id:zoom-image-frame")!;
  expect(Math.abs(galleryFrame.x + galleryFrame.width / 2 - W / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(galleryFrame.y + galleryFrame.height / 2 - H / 2)).toBeLessThanOrEqual(2);

  const filmstrip = gallery.layout("id:zoom-filmstrip")!;
  const galleryZoom = gallery.layout("id:zoom-controls")!;
  expect(galleryFrame.y + galleryFrame.height).toBeLessThanOrEqual(filmstrip.y);
  // Filmstrip (bottom 16, h 44) and bottom-right zoom pill (bottom 20, h 36) share the exact vertical centerline.
  expect(Math.abs(filmstrip.y + filmstrip.height / 2 - (galleryZoom.y + galleryZoom.height / 2))).toBeLessThanOrEqual(1);
  // Zooming in hides left/right gallery chevrons so they never block the magnified photo.
  expect(gallery.viewStyle("id:zoom-next-wrap")?.opacity).toBe(1);
  await gallery.press("label:Zoom in");
  await gallery.waitUntil(() => gallery.viewStyle("id:zoom-next-wrap")?.opacity === 0);
  await gallery.press("label:Reset zoom");
  await gallery.waitUntil(() => gallery.viewStyle("id:zoom-next-wrap")?.opacity === 1);

  // Narrow window (< 680px): gallery zoom capsule folds down to percentage reset only.
  await gallery.setViewport(620, 700);
  await gallery.waitUntil(() => gallery.count("label:Zoom in") === 0);
  expect(gallery.count("label:Reset zoom")).toBe(1);

  await gallery.keyboard.press("escape");
  await gallery.waitUntil(() => gallery.count("id:zoom-image-frame") === 0);
}, 60000);

test("the native image menu follows fit, actual size and maximum zoom", async () => {
  await writePattern();
  const app = await open("./dev/ZoomStage.tsx", { width: 800, height: 600, platform: "macos", locale: "en-US" });
  const viewport = "id:zoom-image-viewport";
  const disabled = (label: string) => app.menu()?.find((entry) => entry.label === label)?.disabled;
  await app.waitFor("text:50%");
  await app.rightClick(viewport);
  expect(app.menu()?.map((entry) => entry.label)).toEqual([
    "Copy Image", "Save Image As…", "Copy Path", "Open", "Show in Finder", "Zoom In", "Zoom Out", "Actual Size", "Fit to Window",
  ]);
  expect(disabled("Zoom In")).toBe(false);
  expect(disabled("Zoom Out")).toBe(true);
  expect(disabled("Fit to Window")).toBe(true);
  expect(disabled("Actual Size")).toBe(false);
  await app.chooseMenuItem("Actual Size");
  await app.waitFor("text:100%");
  await app.rightClick(viewport);
  expect(disabled("Actual Size")).toBe(true);
  expect(disabled("Zoom Out")).toBe(false);
  expect(disabled("Fit to Window")).toBe(false);
  for (const percent of [140, 196, 200]) {
    await app.chooseMenuItem("Zoom In");
    await app.waitFor(`text:${percent}%`);
    await app.rightClick(viewport);
  }
  expect(disabled("Zoom In")).toBe(true);
  await app.chooseMenuItem("Zoom Out");
  await app.waitFor("text:143%");
  await app.rightClick(viewport);
  await app.chooseMenuItem("Fit to Window");
  await app.waitFor("text:50%");
}, 15000);
