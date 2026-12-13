import zlib from "zlib";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { decodeLumGrid, pixelDiff, type Grid } from "./dev/frames";

type Scheme = "light" | "dark";

let screenshotsAvailable = true;
async function shot(app: App, path?: string): Promise<Uint8Array> {
  if (!screenshotsAvailable) return new Uint8Array(0);
  try {
    return await (path ? app.screenshot(path) : app.screenshot());
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    screenshotsAvailable = false;
    return new Uint8Array(0);
  }
}

const LONG_PERSONA_REPLY = Array.from(
  { length: 22 },
  (_, i) => `### Part ${i + 1}\n\nSection ${i + 1} carries enough prose to keep the persona conversation scrolling under its floating identity.`,
).join("\n\n");

const PERSONA_HISTORY = JSON.stringify([
  { role: "user", content: "Write the long review", timestamp: 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: LONG_PERSONA_REPLY }],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
]);

const FIRST_USER_TEXT = "Let's check the top of a longer persona chat with both incoming and outgoing bubbles.";
const LAST_REPLY_TEXT =
  "Response 5 spans across the reading column so words pass directly beneath Pip's slim glass identity pill while the left and right edges remain crisp and readable right up to the title bar.";

const MIXED_CONVERSATION_HISTORY = JSON.stringify([
  {
    role: "user",
    content: FIRST_USER_TEXT,
    timestamp: 1,
  },
  {
    role: "assistant",
    content: [
      {
        type: "text",
        text: "First reply near the very top of the conversation: when you scroll all the way up, this oldest message should land cleanly below the floating identity pill.",
      },
    ],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
  ...Array.from({ length: 5 }, (_, i) => [
    {
      role: "user",
      content: `Round ${i + 1}: keep the side bubbles and text razor sharp outside the floating pill's own edge.`,
      timestamp: 10 + i * 2,
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            i === 4
              ? LAST_REPLY_TEXT
              : `Response ${i + 1} spans across the reading column so words pass directly beneath Pip's slim glass identity pill while the left and right edges remain crisp and readable right up to the title bar.`,
        },
      ],
      provider: "test",
      model: "test",
      timestamp: 11 + i * 2,
      stopReason: "stop",
    },
  ]).flat(),
]);

const launch = (
  colorScheme: Scheme,
  withWallpaper: boolean,
  scenario: "history" | "welcome" = "history",
  history = PERSONA_HISTORY,
) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": scenario,
      ...(scenario === "history" ? { "harness.history": history } : {}),
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme }),
      ...(withWallpaper ? { "harness.wallpaper": "{}" } : {}),
    },
  });

const centerX = (box: { x: number; width: number }) => box.x + box.width / 2;

function pillFrame(app: App) {
  const capsule = app.layout("id:persona-header-capsule")!;
  const avatar = app.layout("id:persona-header-avatar-frame")!;
  return { capsule, avatar, x: capsule.x, y: capsule.y, width: capsule.width, height: capsule.height };
}

function transcriptProbeBoxes(pill: { x: number; y: number; width: number; height: number }, grid: Grid) {
  const y0 = Math.max(0, Math.floor(pill.y - 2));
  const y1 = Math.min(grid.height, Math.ceil(pill.y + pill.height + 8));
  const reach = 220;
  const gap = 10;
  const left = {
    x0: Math.max(0, Math.floor(pill.x - reach)),
    x1: Math.max(0, Math.floor(pill.x - gap)),
    y0,
    y1,
  };
  const right = {
    x0: Math.min(grid.width, Math.ceil(pill.x + pill.width + gap)),
    x1: Math.min(grid.width, Math.ceil(pill.x + pill.width + reach)),
    y0,
    y1,
  };
  return [left, right].filter((box) => box.x1 > box.x0 && box.y1 > box.y0);
}

async function expectFloatingPillOverTranscript(app: App) {
  const frame = pillFrame(app);
  const { avatar, capsule } = frame;
  const name = app.layout("id:persona-header-name")!;
  expect(avatar.width).toBe(52);
  expect(avatar.height).toBe(avatar.width);
  // The main conversation's identity is the avatar standing over its name alone: a press opens the drawer, so no chevron.
  expect(app.count("id:persona-header-chevron")).toBe(0);
  expect(name.height).toBe(26);
  expect(name.width).toBeLessThan(180);
  expect(name.width).toBeGreaterThan(36);
  expect(Math.abs(centerX(avatar) - centerX(name))).toBeLessThanOrEqual(1);
  expect(name.y).toBe(avatar.y + avatar.height - 6);
  expect(capsule.y).toBe(11);
  expect(app.count("id:persona-header-scrim")).toBe(0);

  const beforeAvatar = { ...avatar };
  const beforeCapsule = { ...capsule };
  const firstShot = await shot(app);
  const before = firstShot.length > 0 ? decodeLumGrid(firstShot, 2) : undefined;
  const boxes = before ? transcriptProbeBoxes(frame, before) : [];
  if (before) expect(boxes.length).toBeGreaterThan(0);
  let moved = 0;

  for (const delta of [-420, -360, -300]) {
    await app.scroll("label:Conversation", delta);
    await app.wait(120);
    expect(app.layout("id:persona-header-avatar-frame")).toEqual(beforeAvatar);
    expect(app.layout("id:persona-header-capsule")).toEqual(beforeCapsule);
    const frameShot = await shot(app);
    if (!before || frameShot.length === 0) continue;
    const frameNow = decodeLumGrid(frameShot, 2);
    for (const box of boxes) {
      moved = Math.max(moved, pixelDiff(before, frameNow, box.x0, box.x1, box.y0, box.y1, 4));
    }
  }
  if (before) expect(moved).toBeGreaterThan(0);
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const withWallpaper of [false, true]) {
    test(`Persona identity floats as an avatar over a slim glass name plate over the transcript ${colorScheme} ${withWallpaper ? "wallpaper" : "plain"}`, async () => {
      const app = await launch(colorScheme, withWallpaper);
      await app.waitFor("id:sidebar-pip");
      await app.press("id:sidebar-pip");
      await app.waitFor("text:Part 22");
      await app.waitFor("id:persona-header-capsule");
      await shot(app, `.nsh/shots/persona-header-rest-${withWallpaper ? "wallpaper" : "plain"}-${colorScheme}.png`);
      await expectFloatingPillOverTranscript(app);
    }, 120000);
  }
}

test("Persona identity hover lifts the avatar while the identity keeps its frame", async () => {
  const app = await launch("light", false);
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Part 22");
  await app.waitFor("id:persona-header-hitarea");
  const restShot = await shot(app);
  const before = app.layout("id:persona-header-capsule")!;
  const avatar = app.layout("id:persona-header-avatar-frame")!;
  await app.hover("id:persona-header-hitarea");
  await app.wait(220);
  const hoverShot = await shot(app);
  const after = app.layout("id:persona-header-capsule")!;
  expect(after.x).toBe(before.x);
  expect(after.width).toBe(before.width);
  expect(after.height).toBe(before.height);
  if (restShot.length > 0 && hoverShot.length > 0) {
    const rest = decodeLumGrid(restShot, 2);
    const hovering = decodeLumGrid(hoverShot, 2);
    const k = rest.width / 1180;
    const x0 = Math.max(0, Math.floor(avatar.x * k));
    const x1 = Math.min(rest.width, Math.ceil((avatar.x + avatar.width) * k));
    const y0 = Math.max(0, Math.floor((avatar.y - 2) * k));
    const y1 = Math.min(rest.height, Math.ceil((avatar.y + avatar.height + 2) * k));
    expect(pixelDiff(rest, hovering, x0, x1, y0, y1, 4)).toBeGreaterThan(0);
  }
  await shot(app, ".nsh/shots/persona-header-hover-light.png");
}, 120000);

for (const colorScheme of ["light", "dark"] as const) {
  test(`the blank persona welcome owns the centered identity without a duplicate floating header ${colorScheme}`, async () => {
    const app = await launch(colorScheme, false, "welcome");
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Hey, I'm Pip.");
    await app.waitFor("id:persona-welcome-avatar");
    expect(app.count("id:persona-header")).toBe(0);
    expect(app.count("id:persona-starter-capsules")).toBe(0);
    expect(app.count("id:persona-welcome-engine")).toBe(0);
    expect(app.count("id:composer-engine")).toBe(1);
    await shot(app, `.nsh/shots/persona-welcome-empty-${colorScheme}.png`);

    // The first sent message hands identity back to the floating header without a second avatar.
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
    await app.waitFor("id:persona-header-capsule");
    await app.waitUntil(() => app.count("id:persona-welcome-avatar") === 0);
    expect(app.count("id:persona-welcome-engine")).toBe(0);
    expect(app.count("id:persona-header-avatar")).toBe(1);
  }, 120000);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function makeCardPng(width: number, height: number, bg: [number, number, number], accent: [number, number, number]): Uint8Array {
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 4;
      const border = x < 16 || x >= width - 16 || y < 16 || y >= height - 16;
      const header = y >= 16 && y < 96 && x >= 16 && x < width - 16;
      const sidebar = x >= 16 && x < Math.round(width * 0.22) && y >= 96 && y < height - 16;
      const card = x >= Math.round(width * 0.28) && x < Math.round(width * 0.92) && y >= 140 && y < height - 120;
      const pill = x >= Math.round(width * 0.56) && x < Math.round(width * 0.88) && y >= 190 && y < 250;
      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      if (border) {
        r = Math.max(0, bg[0] - 18);
        g = Math.max(0, bg[1] - 18);
        b = Math.max(0, bg[2] - 18);
      } else if (header || sidebar) {
        r = Math.max(0, bg[0] - 10);
        g = Math.max(0, bg[1] - 10);
        b = Math.max(0, bg[2] - 10);
      } else if (pill) {
        r = accent[0];
        g = accent[1];
        b = accent[2];
      } else if (card) {
        r = Math.min(255, bg[0] + 10);
        g = Math.min(255, bg[1] + 10);
        b = Math.min(255, bg[2] + 10);
      }
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  const compressed = zlib.deflateSync(raw);
  const ihdr = new Uint8Array(13);
  const iView = new DataView(ihdr.buffer);
  iView.setUint32(0, width);
  iView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  out.set(sig, 0);
  out.set(c1, sig.length);
  out.set(c2, sig.length + c1.length);
  out.set(c3, sig.length + c1.length + c2.length);
  return out;
}

function mediaHistory(imagePath: string, label: string) {
  const cards = Array.from({ length: 3 }, (_, i) => `![${label} ${i + 1}](${imagePath})`).join("\n\n");
  return JSON.stringify([
    { role: "user", content: `Show the ${label.toLowerCase()} contrast probe`, timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: cards }],
      provider: "test",
      model: "test",
      timestamp: 2,
      stopReason: "stop",
    },
  ]);
}

test("dark and bright media cards pass directly beneath the glass pill without any exterior fog", async () => {
  const dataUrl = (png: Uint8Array) => `data:image/png;base64,${Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64")}`;
  const darkCard = dataUrl(makeCardPng(1200, 840, [34, 36, 44], [99, 102, 241]));
  const brightCard = dataUrl(makeCardPng(1200, 840, [242, 245, 248], [46, 178, 172]));

  for (const [colorScheme, imagePath, label, shotName] of [
    ["light", darkCard, "Dark interface card", "persona-header-dark-under-light.png"],
    ["dark", brightCard, "Bright interface card", "persona-header-light-under-dark.png"],
  ] as const) {
    const app = await launch(colorScheme, false, "history", mediaHistory(imagePath, label));
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor("id:persona-header-capsule");
    await app.waitUntil(() => app.count("id:media-image-card") === 3, { timeout: 8000 });
    await app.wait(250);
    expect(app.count("id:persona-header-scrim")).toBe(0);
    const capsule = app.layout("id:persona-header-capsule")!;
    const cards = Array.from({ length: app.count("id:media-image-card") }, (_, index) => app.layout(`id:media-image-card >> nth=${index}`)).filter(
      (box): box is NonNullable<typeof box> => Boolean(box),
    );
    const overlapping = cards.find(
      (box) => box.y < capsule.y + capsule.height && box.y + box.height > capsule.y && box.x < capsule.x + capsule.width && box.x + box.width > capsule.x,
    );
    expect(overlapping).toBeTruthy();
    await shot(app, `.nsh/shots/${shotName}`);
  }
}, 180000);

test("mixed persona conversation keeps side bubbles crisp and clears the oldest message at the top", async () => {
  for (const [colorScheme, withWallpaper] of [
    ["light", false],
    ["dark", false],
    ["light", true],
    ["dark", true],
  ] as const) {
    const app = await launch(colorScheme, withWallpaper, "history", MIXED_CONVERSATION_HISTORY);
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor(`text:${LAST_REPLY_TEXT}`);
    await app.waitFor("id:persona-header-capsule");
    await app.scroll("label:Conversation", -180);
    await app.wait(150);
    await shot(app, `.nsh/shots/persona-header-mixed-${withWallpaper ? "wallpaper" : "plain"}-${colorScheme}.png`);

    if (colorScheme === "light" && !withWallpaper) {
      // Scroll all the way to the top: the very first message must clear the floating pill.
      await app.scroll("label:Conversation", -4000);
      await app.wait(300);
      await app.waitFor(`text:${FIRST_USER_TEXT}`);
      const topShot = await shot(app, ".nsh/shots/persona-header-top-light.png");
      expect(app.shows(`text:${FIRST_USER_TEXT}`)).toBe(true);
      if (topShot.length > 0) {
        // Verify visually on macOS that the band beside the pill is clean page background
        // (no oldest-message bubble clipped behind the pill) while the first bubble sits below it.
        const grid = decodeLumGrid(topShot, 2);
        const frame = pillFrame(app);
        const besideX0 = Math.min(grid.width - 1, Math.ceil(frame.x + frame.width + 24));
        const besideX1 = Math.min(grid.width, Math.ceil(frame.x + frame.width + 180));
        const pillBandY0 = Math.max(0, Math.floor(frame.y + 4));
        const pillBandY1 = Math.min(grid.height, Math.ceil(frame.y + frame.height - 4));
        const belowBandY0 = Math.min(grid.height - 1, Math.ceil(frame.y + frame.height + 16));
        const belowBandY1 = Math.min(grid.height, Math.ceil(frame.y + frame.height + 84));
        let minBesideLum = 255;
        for (let y = pillBandY0; y < pillBandY1; y++) {
          for (let x = besideX0; x < besideX1; x++) {
            minBesideLum = Math.min(minBesideLum, grid.data[y * grid.width + x]);
          }
        }
        let minBelowLum = 255;
        for (let y = belowBandY0; y < belowBandY1; y++) {
          for (let x = besideX0; x < besideX1; x++) {
            minBelowLum = Math.min(minBelowLum, grid.data[y * grid.width + x]);
          }
        }
        expect(minBesideLum).toBeGreaterThan(240);
        expect(minBelowLum).toBeLessThan(180);
      }
    }
  }
}, 180000);

for (const colorScheme of ["light", "dark"] as const) {
  test(`Persona engine panel opens from the identity in ${colorScheme}`, async () => {
    const app = await launch(colorScheme, false);
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Part 22");
    await app.waitFor("id:persona-header-capsule");
    // The capsule opens Agent Space; its Settings tab carries the identity and engine panel.
    await app.hover("id:persona-header-capsule");
    await app.wait(220);
    await app.press("id:persona-header-capsule");
    await app.waitFor("id:persona-inspector");
    await app.waitFor("id:agent-settings-engine-trigger");
    await app.press("id:agent-settings-engine-trigger");
    await app.waitFor("id:agent-settings-run-engine-panel");
    await app.waitFor("id:agent-settings-run-model-claude-sonnet-4-5");
    expect(app.count("id:agent-settings-run-engine-pi")).toBe(1);
    expect(app.count("id:agent-settings-run-thinking-fader")).toBe(1);
    expect(app.accessibility("id:agent-settings-run-thinking-medium")?.selected).toBe(true);
    await shot(app, `.nsh/shots/persona-engine-panel-${colorScheme}.png`);
    await shot(app, `/tmp/pipi-engine-panel-${colorScheme}.png`);
  }, 120000);
}
