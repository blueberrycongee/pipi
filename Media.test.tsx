// Inline media in the message stream: Markdown images/galleries/audio/deliverables,
// orchestration `present_files` + tool `ImageContent` surviving turn folds, user
// file attachments (`<attachment ... />`), safe remote link cards, and zoom preview.
//
//   nsh test Media.test.tsx --target macos   # writes .nsh/shots/media-*.png
import * as fs from "fs/promises";
import zlib from "zlib";
import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);
import wideVideoUrl from "./dev/media-fixture-wide.mp4";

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

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const rowLen = 1 + width * 4;
  const raw = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i++) {
    s1 = (s1 + raw[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  const zlib = new Uint8Array(2 + 5 + raw.length + 4);
  const zView = new DataView(zlib.buffer);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01; // final uncompressed DEFLATE block
  zView.setUint16(3, raw.length, true);
  zView.setUint16(5, ~raw.length & 0xffff, true);
  zlib.set(raw, 7);
  zView.setUint32(7 + raw.length, adler, false);

  const ihdr = new Uint8Array(13);
  const iView = new DataView(ihdr.buffer);
  iView.setUint32(0, width);
  iView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", zlib);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  out.set(sig, 0);
  out.set(c1, sig.length);
  out.set(c2, sig.length + c1.length);
  out.set(c3, sig.length + c1.length + c2.length);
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
      } else if (header) {
        r = Math.max(0, bg[0] - 8);
        g = Math.max(0, bg[1] - 8);
        b = Math.max(0, bg[2] - 8);
      } else if (sidebar) {
        r = Math.max(0, bg[0] - 12);
        g = Math.max(0, bg[1] - 12);
        b = Math.max(0, bg[2] - 12);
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

function makeSolidBmp(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const rowSize = (width * 3 + 3) & ~3;
  const pixelsSize = rowSize * height;
  const out = new Uint8Array(54 + pixelsSize);
  const view = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  view.setUint32(2, out.length, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelsSize, true);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = 54 + y * rowSize + x * 3;
      out[px] = b;
      out[px + 1] = g;
      out[px + 2] = r;
    }
  }
  return out;
}

function makeSilentWav(): Uint8Array {
  const sampleCount = 800; // 0.1s at 8kHz mono PCM
  const dataSize = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true); // 8kHz
  view.setUint32(28, 16000, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

test("inline media renders Markdown galleries, audio/PDF cards, remote link safety, user attachments, and zoom", async () => {
  const tmpDir = tempDir("pipi-media-test");
  await fs.mkdir(tmpDir, { recursive: true });
  const iconTmp = `${tmpDir}/icon.png`;
  const bannerTmp = `${tmpDir}/banner.png`;
  const wavPath = `${tmpDir}/voice-demo.wav`;
  const pdfPath = `${tmpDir}/release-brief.pdf`;
  const missingPng = `${tmpDir}/missing-preview.png`;

  await fs.writeFile(iconTmp, makeSolidPng(96, 96, 46, 178, 172));
  await fs.writeFile(bannerTmp, makeSolidPng(120, 80, 99, 102, 241));
  await fs.writeFile(wavPath, makeSilentWav());
  await fs.writeFile(pdfPath, "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

  const markdownReply = [
    "Here are the generated media assets and deliverable files:",
    "",
    `![Icon](${iconTmp}) ![Banner](${bannerTmp})`,
    "",
    `[Voice walkthrough](${wavPath})`,
    "",
    `[Release brief PDF](${pdfPath})`,
    "",
    `![Missing screenshot](${missingPng})`,
    "",
    "![Remote telemetry chart](https://example.com/chart.png)",
  ].join("\n");

  try {
    for (const scheme of ["dark", "light"] as const) {
      const app = await open("./Harness.tsx", {
        width: 1120,
        height: 820,
        platform: "macos",
        locale: "en-US",
        colorScheme: scheme,
        storage: {
          "harness.scenario": "welcome",
          "harness.reply": markdownReply,
        },
      });
      await app.waitFor("text:What are we building?");

      // User pastes local audio + PDF files (Finder `file://` URIs): they become composer file cards, not raw paths.
      await app.paste("label:Message", { uris: [`file://${wavPath}`, `file://${pdfPath}`] });
      await app.waitFor("label:Attachments");
      await app.waitUntil(() => app.count("id:composer-file") === 2);
      await app.type("label:Message", "Review these media deliverables please");
      await app.submit("label:Message");

      await app.waitFor("text:Here are the generated media assets and deliverable files:");
      // Local PNGs render as 2 native image cards; remote https URL never auto-fetches into an image card.
      await app.waitUntil(() => app.count("id:media-image-card") === 2);
      // User audio + assistant Markdown audio = 2 audio cards.
      await app.waitUntil(() => app.count("id:media-audio-card") === 2);
      // User PDF + assistant PDF + missing image fallback + remote https card = 4 file cards.
      await app.waitUntil(() => app.count("id:media-file-card") === 4);
      // Raw wire tags stay hidden from bubble text, and missing file shows honest status.
      expect(app.count("text:<attachment")).toBe(0);
      await app.waitFor("text:PNG · File not found");

      await shot(app, `media-${scheme}`);

      if (scheme === "dark") {
        // Clicking an inline image opens the full-stage ZoomLayer with stream prev/next navigation; Escape closes it.
        await app.press("label:Icon");
        await app.waitFor("label:Close preview");
        await app.waitFor("text:1 / 2");
        await app.press("label:Next image");
        await app.waitFor("text:2 / 2");
        await app.waitFor("text:Banner");
        await app.press("label:Previous image");
        await app.waitFor("text:1 / 2");
        await shot(app, "media-zoom-dark");
        await app.keyboard.press("escape");
        await app.waitUntil(() => app.count("label:Close preview") === 0);
      }
    }
  } finally {
    await fs.unlink(iconTmp).catch(() => undefined);
    await fs.unlink(bannerTmp).catch(() => undefined);
    await fs.unlink(wavPath).catch(() => undefined);
    await fs.unlink(pdfPath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("inline video reserves its widescreen frame and the preview menu controls playback", async () => {
  const tmpDir = tempDir("pipi-media-video");
  await fs.mkdir(tmpDir, { recursive: true });
  const videoPath = `${tmpDir}/wide-cut.mp4`;
  await fs.writeFile(videoPath, new Uint8Array(await (await fetch(wideVideoUrl)).arrayBuffer()));

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 820,
      platform: "macos",
      locale: "en-US",
      colorScheme: "dark",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": `Here is the final cut: [wide-cut.mp4](${videoPath})`,
      },
    });
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "show the video");
    await app.submit("label:Message");
    await app.waitFor("id:media-video-card", { timeout: 10_000 });
    await app.wait(100);

    const card = app.layout("id:media-video-card")!;
    const frame = app.layout("id:media-video-frame")!;
    expect(card.width).toBe(520);
    expect(frame.height).toBe(293);
    expect(frame.height / frame.width).toBeGreaterThan(0.54);
    expect(frame.height / frame.width).toBeLessThan(0.59);

    await app.rightClick("id:media-video-card");
    await app.chooseMenuItem("Preview");
    await app.waitFor("id:zoom-video");
    const labels = () => app.menu()?.map((entry) => entry.label);
    await app.rightClick("id:zoom-video");
    expect(labels()).toEqual(["Pause", "Mute", "Open", "Show in Finder", "Copy Path"]);
    await app.chooseMenuItem("Pause");
    await app.rightClick("id:zoom-video");
    expect(labels()).toContain("Play");
    await app.chooseMenuItem("Mute");
    await app.rightClick("id:zoom-video");
    expect(labels()).toContain("Unmute");
    await app.chooseMenuItem("Play");
    await app.rightClick("id:zoom-video");
    expect(labels()).toContain("Pause");
    await app.chooseMenuItem("Unmute");
    await app.rightClick("id:zoom-video");
    expect(labels()).toContain("Mute");
    await app.chooseMenuItem("Copy Path");
    await app.waitUntil(() => app.clipboard() === videoPath);
  } finally {
    await fs.unlink(videoPath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("present_files and tool ImageContent surface outside collapsed turn folds", async () => {
  const tmpDir = tempDir("pipi-media-present");
  await fs.mkdir(tmpDir, { recursive: true });
  const iconTmp = `${tmpDir}/icon.png`;
  const bannerTmp = `${tmpDir}/banner.png`;
  await fs.writeFile(iconTmp, makeSolidPng(96, 96, 46, 178, 172));
  await fs.writeFile(bannerTmp, makeSolidPng(120, 80, 99, 102, 241));

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 820,
      platform: "macos",
      locale: "en-US",
      colorScheme: "dark",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": "Done — both the curated deliverables and the live screenshot are ready below.",
      },
    });
    await app.waitFor("text:What are we building?");

    await app.type("label:Message", `Please show media: ${iconTmp},${bannerTmp}`);
    await app.submit("label:Message");

    await app.waitFor("text:Done — both the curated deliverables and the live screenshot are ready below.");
    // Curated `present_files` title + its 2 images + `screenshot` tool ImageContent stay visible outside the folded turn!
    await app.waitFor("text:Generated deliverables");
    await app.waitUntil(() => app.count("id:media-image-card") === 3);

    await shot(app, "media-present-dark");
  } finally {
    await fs.unlink(iconTmp).catch(() => undefined);
    await fs.unlink(bannerTmp).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("personal agent lightboxes stay inside the clicked media group", async () => {
  const tmpDir = tempDir("pipi-persona-media");
  await fs.mkdir(tmpDir, { recursive: true });
  const a1 = `${tmpDir}/a1.png`;
  const a2 = `${tmpDir}/a2.png`;
  const b1 = `${tmpDir}/b1.png`;
  const b2 = `${tmpDir}/b2.png`;
  const u1 = `${tmpDir}/u1.png`;
  const u2 = `${tmpDir}/u2.png`;
  const f1 = `${tmpDir}/f1.bmp`;
  const f2 = `${tmpDir}/f2.bmp`;
  await fs.writeFile(a1, makeSolidPng(96, 96, 46, 178, 172));
  await fs.writeFile(a2, makeSolidPng(96, 96, 99, 102, 241));
  await fs.writeFile(b1, makeSolidPng(96, 96, 234, 88, 12));
  await fs.writeFile(b2, makeSolidPng(96, 96, 22, 163, 74));
  await fs.writeFile(u1, makeSolidPng(96, 96, 220, 38, 127));
  await fs.writeFile(u2, makeSolidPng(96, 96, 250, 204, 21));
  await fs.writeFile(f1, makeSolidBmp(96, 96, 14, 165, 233));
  await fs.writeFile(f2, makeSolidBmp(96, 96, 168, 85, 247));

  const showMedia = async (app: App, first: string, second: string) => {
    await app.type("label:Message", `show media: ${first},${second}`);
    await app.submit("label:Message");
  };

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 1100,
      platform: "macos",
      locale: "en-US",
      colorScheme: "dark",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": "Here are the images.",
      },
    });
    await app.waitFor("text:What are we building?");
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Hey, I'm Pip.");

    // Two Pip turns each present a two-image group plus one separate screenshot card.
    await showMedia(app, a1, a2);
    await app.waitUntil(() => app.count("text:Generated deliverables") === 1);
    await app.waitFor("label:a1.png");
    await showMedia(app, b1, b2);
    await app.waitUntil(() => app.count("text:Generated deliverables") === 2);
    await app.waitFor("label:b1.png");

    // The second present_files group browses as exactly two photos, never as part of the whole conversation.
    await app.press("label:b1.png");
    await app.waitFor("label:Close preview");
    await app.waitFor("text:1 / 2");
    expect(app.count("id:zoom-thumb")).toBe(2);
    await app.press("label:Next image");
    await app.waitFor("text:2 / 2");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Close preview") === 0);

    // The separate screenshot card is a single-photo preview: no badge, arrows, or filmstrip.
    await app.press("label:image.png >> nth=0");
    await app.waitFor("label:Close preview");
    await app.wait(120);
    expect(app.count("id:zoom-thumb")).toBe(0);
    expect(app.count("label:Next image")).toBe(0);
    expect(app.count("label:Previous image")).toBe(0);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Close preview") === 0);

    // A user message's two attachments likewise form their own closed group.
    await app.paste("label:Message", { uris: [`file://${u1}`, `file://${u2}`] });
    await app.waitFor("label:u1.png");
    await app.waitFor("label:u2.png");
    await app.type("label:Message", "these two are mine");
    await app.submit("label:Message");
    await app.waitFor("label:Preview image 1");
    await app.press("label:Preview image 1");
    await app.waitFor("label:Close preview");
    await app.waitFor("text:1 / 2");
    expect(app.count("id:zoom-thumb")).toBe(2);
    await app.press("label:Next image");
    await app.waitFor("text:2 / 2");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Close preview") === 0);

    // Image files attached as files (rather than pasted pixels) stay grouped by that user message too.
    await app.paste("label:Message", { uris: [`file://${f1}`, `file://${f2}`] });
    await app.waitUntil(() => app.count("id:composer-file") === 2);
    await app.type("label:Message", "and these as files");
    await app.submit("label:Message");
    await app.waitFor("label:f1.bmp");
    await app.press("label:f1.bmp");
    await app.waitFor("label:Close preview");
    await app.waitFor("text:1 / 2");
    expect(app.count("id:zoom-thumb")).toBe(2);
    await app.press("label:Next image");
    await app.waitFor("text:2 / 2");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Close preview") === 0);
  } finally {
    for (const path of [a1, a2, b1, b2, u1, u2, f1, f2]) await fs.unlink(path).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("full-stage image lightbox fills the window and switches across stream photos with arrows, chevrons, and filmstrip", async () => {
  const tmpDir = tempDir("pipi-media-stage");
  await fs.mkdir(tmpDir, { recursive: true });
  const shotLight = `${tmpDir}/preview-light.png`;
  const shotDark = `${tmpDir}/preview-dark.png`;
  const shotDetail = `${tmpDir}/preview-detail.png`;
  await fs.writeFile(shotLight, makeCardPng(1600, 1060, [246, 247, 250], [67, 97, 238]));
  await fs.writeFile(shotDark, makeCardPng(1600, 1060, [34, 36, 44], [99, 102, 241]));
  await fs.writeFile(shotDetail, makeCardPng(1000, 1400, [242, 245, 248], [46, 178, 172]));

  const reply = [
    "Pip SMS / iMessage Redesign Previews:",
    "",
    `![Pip SMS Typing Indicator (Light)](${shotLight}) ![Pip SMS Typing Indicator (Dark)](${shotDark})`,
    "",
    `And the portrait layout check: ![Mobile Detail Check](${shotDetail})`,
  ].join("\n");

  try {
    for (const scheme of ["light", "dark"] as const) {
      const app = await open("./Harness.tsx", {
        width: 1280,
        height: 860,
        platform: "macos",
        locale: "en-US",
        colorScheme: scheme,
        storage: {
          "harness.scenario": "welcome",
          "harness.reply": reply,
        },
      });
      await app.waitFor("text:What are we building?");
      await app.type("label:Message", "Show previews");
      await app.submit("label:Message");
      await app.waitUntil(() => app.count("id:media-image-card") === 3);

      // Open the first preview in the full-stage lightbox.
      await app.press("label:Pip SMS Typing Indicator (Light)");
      await app.waitFor("label:Close preview");
      await app.waitFor("text:1 / 3");
      await app.waitUntil(() => app.count("id:zoom-thumb") === 3);
      await shot(app, `media-lightbox-${scheme}-1`);

      // Probe ArrowRight (live desktop target drives keys; headless skips plain key dispatch).
      await app.keyboard.press("ArrowRight");
      await app.wait(180);
      if (app.texts().includes("2 / 3")) {
        await app.waitFor("text:Pip SMS Typing Indicator (Dark)");
        await shot(app, `media-lightbox-${scheme}-2`);
        await app.keyboard.press("ArrowRight");
        await app.waitFor("text:3 / 3");
        await app.waitFor("text:Mobile Detail Check");
        await app.keyboard.press("ArrowLeft");
        await app.waitFor("text:2 / 3");
      } else {
        await app.press("label:Next image");
        await app.waitFor("text:2 / 3");
        await app.waitFor("text:Pip SMS Typing Indicator (Dark)");
        await shot(app, `media-lightbox-${scheme}-2`);
      }

      // Clicking a thumbnail jumps directly to the third photo.
      await app.press("id:zoom-thumb >> nth=2");
      await app.waitFor("text:3 / 3");
      await app.waitFor("text:Mobile Detail Check");
      if (scheme === "light") await shot(app, "media-lightbox-light-3");

      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count("label:Close preview") === 0);
    }
  } finally {
    await fs.unlink(shotLight).catch(() => undefined);
    await fs.unlink(shotDark).catch(() => undefined);
    await fs.unlink(shotDetail).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("a file card opens in the person's editor: the left half opens, the menu picks another for every card", async () => {
  const tmpDir = tempDir("pipi-media-editor");
  await fs.mkdir(tmpDir, { recursive: true });
  const notePath = `${tmpDir}/launch-notes.md`;
  const planPath = `${tmpDir}/rollout-plan.md`;
  const pdfPath = `${tmpDir}/release-brief.pdf`;
  await fs.writeFile(notePath, "# Launch notes\n\nShip it.\n");
  await fs.writeFile(planPath, "# Rollout plan\n\nSlowly.\n");
  await fs.writeFile(pdfPath, "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

  const reply = ["Here are the documents:", "", `[Launch notes](${notePath})`, "", `[Rollout plan](${planPath})`, "", `[Release brief](${pdfPath})`].join("\n");
  const editors = [
    { id: "typora", name: "Typora", kind: "markdown" },
    { id: "obsidian", name: "Obsidian", kind: "markdown" },
    { id: "cursor", name: "Cursor", kind: "code" },
    { id: "vscode", name: "VS Code", kind: "code" },
  ];
  const opened = (app: App): { editor: string; path: string }[] => JSON.parse(app.storage()["harness.opened"] ?? "[]");
  const boxes = (app: App) =>
    JSON.stringify(
      [0, 1, 2].flatMap((n) => ["id:editor-split", "id:editor-open", "id:editor-menu"].map((selector) => app.layout(`${selector} >> nth=${n}`))),
    );

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 820,
      platform: "macos",
      locale: "en-US",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": reply,
        "harness.editors": JSON.stringify(editors),
      },
    });
    const menu = () => app.menu() ?? [];
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "Where are the documents?");
    await app.submit("label:Message");
    await app.waitFor("text:Here are the documents:");
    await app.waitUntil(() => app.count("id:media-file-card") === 3);

    // Each card ends in one split button: the editor's half, then the list's.
    expect(app.count("id:editor-split")).toBe(3);
    expect(app.count("id:editor-open")).toBe(3);
    expect(app.count("id:editor-menu")).toBe(3);
    const split = app.layout("id:editor-split >> nth=0")!;
    const left = app.layout("id:editor-open >> nth=0")!;
    const right = app.layout("id:editor-menu >> nth=0")!;
    const card = app.layout("id:media-file-card >> nth=0")!;
    expect(split.width).toBe(54);
    expect(split.height).toBe(28);
    expect(left.x).toBeGreaterThanOrEqual(split.x);
    expect(left.x + left.width).toBeLessThanOrEqual(right.x);
    expect(right.x + right.width).toBeLessThanOrEqual(split.x + split.width + 0.5);
    expect(split.x + split.width).toBeLessThanOrEqual(card.x + card.width);

    // Nothing was chosen: the two notes go to the writing tool found here, the PDF to the system's handler.
    await app.waitUntil(() => app.count("label:Open in Typora") === 2);
    expect(app.count("label:Open with System Default")).toBe(1);
    const before = boxes(app);

    // The left half opens the file in the editor it shows.
    await app.press("id:editor-open >> nth=0");
    await app.waitUntil(() => opened(app).length === 1);
    expect(opened(app)[0]).toEqual({ editor: "typora", path: notePath });

    // The right half lists what this machine has, the one in use checked.
    await app.press("id:editor-menu >> nth=0");
    await app.waitUntil(() => menu().length > 0);
    expect(menu().map((entry) => entry.label)).toEqual([
      "Typora",
      "Obsidian",
      "Cursor",
      "VS Code",
      "Open in pipi",
      "System Default",
      "Show in Finder",
      "Copy Path",
    ]);
    expect(menu().filter((entry) => entry.checked).map((entry) => entry.label)).toEqual(["Typora"]);

    // Picking one opens the file there at once, and is the editor from then on — on every card.
    await app.chooseMenuItem("Cursor");
    await app.waitUntil(() => opened(app).length === 2);
    expect(opened(app)[1]).toEqual({ editor: "cursor", path: notePath });
    await app.waitUntil(() => app.count("label:Open in Cursor") === 2);
    expect(app.count("label:Open in Typora")).toBe(0);
    expect(app.count("label:Open with System Default")).toBe(1);
    expect(JSON.parse(app.storage()["pipi.prefs.v1"]).externalEditor).toBe("cursor");
    // The icon changed inside its box: no half of the button moved.
    expect(boxes(app)).toBe(before);

    await app.press("id:editor-menu >> nth=0");
    await app.waitUntil(() => menu().length > 0);
    expect(menu().filter((entry) => entry.checked).map((entry) => entry.label)).toEqual(["Cursor"]);
    await app.closeMenu();

    // The other note's button follows the choice without having been touched.
    await app.press("id:editor-open >> nth=1");
    await app.waitUntil(() => opened(app).length === 3);
    expect(opened(app)[2]).toEqual({ editor: "cursor", path: planPath });

    // What no editor reads keeps the system's handler, and its menu offers nothing else to open with.
    await app.press("label:Open with System Default");
    await app.waitUntil(() => opened(app).length === 4);
    expect(opened(app)[3]).toEqual({ editor: "system", path: pdfPath });
    expect(JSON.parse(app.storage()["pipi.prefs.v1"]).externalEditor).toBe("cursor");

    // The card's own menu offers the same list.
    await app.rightClick("id:media-file-card >> nth=0");
    await app.waitUntil(() => menu().length > 0);
    const labels = menu().map((entry) => entry.label);
    expect(labels).toContain("Open With > Typora");
    expect(labels).toContain("Open With > System Default");
    expect(menu().find((entry) => entry.label === "Open With > Cursor")?.checked).toBe(true);
    await app.chooseMenuItem("Open With > System Default");
    await app.waitUntil(() => opened(app).length === 5);
    expect(opened(app)[4]).toEqual({ editor: "system", path: notePath });
    await app.waitUntil(() => app.count("label:Open with System Default") === 3);
    expect(JSON.parse(app.storage()["pipi.prefs.v1"]).externalEditor).toBe("system");

    // The card's body still reads a note in pipi's own page.
    await app.press("label:Launch notes");
    await app.waitFor("id:doc-status");
    expect(opened(app).length).toBe(5);
  } finally {
    await fs.unlink(notePath).catch(() => undefined);
    await fs.unlink(planPath).catch(() => undefined);
    await fs.unlink(pdfPath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("inline menus, gallery context actions and mod+c use the displayed image", async () => {
  const dir = tempDir("pipi-gallery-menu");
  await fs.mkdir(dir);
  const first = `${dir}/first.png`;
  const second = `${dir}/second.png`;
  await fs.writeFile(first, makeSolidPng(48, 48, 10, 40, 90));
  await fs.writeFile(second, makeSolidPng(80, 48, 10, 90, 40));
  const remote = "https://example.com/photo.png";
  const app = await open("./Harness.tsx", {
    width: 1120, height: 820, platform: "macos", locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.reply": `![First](${first}) ![Second](${second})\n\n![Remote](${remote})` },
  });
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "Show pictures");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:media-image-card") === 2);
  await app.rightClick("id:media-file-card");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["Preview", "Copy Image", "Save Image As…", "Open Link", "Copy Link"]);
  await app.chooseMenuItem("Copy Link");
  await app.waitUntil(() => app.clipboard() === remote);
  expect(app.requests().some((request) => request.url === remote)).toBe(false);
  await app.rightClick("id:media-image-card >> nth=0");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["Preview", "Copy Image", "Save Image As…", "Open", "Show in Finder", "Copy Path"]);
  await app.chooseMenuItem("Preview");
  await app.waitFor("text:1 / 2");
  await app.press("label:Next image");
  await app.waitFor("text:2 / 2");
  await app.rightClick("id:zoom-image-frame");
  await app.chooseMenuItem("Copy Path");
  await app.waitUntil(() => app.clipboard() === second);
  await fs.unlink(first);
  await app.keyboard.press("mod+c");
  await app.waitFor("text:Copied image");
  await app.rightClick("id:zoom-image-viewport");
  await app.chooseMenuItem("Copy Path");
  await app.waitUntil(() => app.clipboard() === second);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Close preview") === 0);
  await app.keyboard.press("mod+c");
  await app.wait(120);
  expect(app.clipboard()).toBe(second);
  await app.rightClick("id:media-file-card");
  await app.chooseMenuItem("Preview");
  await app.waitFor("id:zoom-image-viewport");
  await app.rightClick("id:zoom-image-viewport");
  expect(app.menu()?.map((entry) => entry.label)).toEqual([
    "Copy Image", "Save Image As…", "Copy Link", "Open", "Zoom In", "Zoom Out", "Actual Size", "Fit to Window",
  ]);
  await app.chooseMenuItem("Copy Link");
  await app.waitUntil(() => app.clipboard() === remote);
}, 30000);
