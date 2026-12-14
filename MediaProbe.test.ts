import * as fs from "fs/promises";
import { effect } from "nsh";
import { afterAll, expect, test } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);
import { inlineVideoFrameBox, inlineVideoNaturalDims, rememberInlineVideoDimensions, scaleInlineVideoBox, useFileProbe } from "./views/Media";

async function until(pass: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (!pass()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

test("useFileProbe completion notifies only subscribers of that path", async () => {
  const dir = tempDir("pipi-file-probe");
  const pathA = `${dir}/a.bin`;
  const pathB = `${dir}/b.bin`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(pathA, "a");
  await fs.writeFile(pathB, "b");

  try {
    const probeA = useFileProbe(() => pathA, () => false);
    const probeB = useFileProbe(() => pathB, () => false);
    let aRuns = 0;
    let bRuns = 0;
    effect(() => {
      probeA();
      aRuns++;
    });
    effect(() => {
      probeB();
      bRuns++;
    });
    aRuns = 0;
    bRuns = 0;

    expect(await until(() => probeA() !== undefined && probeB() !== undefined)).toBe(true);
    expect(aRuns).toBe(1);
    expect(bRuns).toBe(1);
    expect(probeA()?.size).toBe(1);
    expect(probeB()?.size).toBe(1);
  } finally {
    await fs.unlink(pathA).catch(() => undefined);
    await fs.unlink(pathB).catch(() => undefined);
    await removeTree(dir);
  }
}, 10000);

test("inline video widescreen fallback matches loaded 16:9 frames exactly in full and narrow widths", () => {
  const cold = inlineVideoFrameBox(undefined);
  expect(cold).toEqual({ width: 520, height: 293 });

  for (const natural of [
    { width: 1920, height: 1080 },
    { width: 1280, height: 720 },
    { width: 3840, height: 2160 },
  ]) {
    const loaded = inlineVideoFrameBox(natural);
    expect(loaded.width - cold.width).toBe(0);
    expect(loaded.height - cold.height).toBe(0);
    for (const measured of [0, cold.width, 360]) {
      const coldBox = scaleInlineVideoBox(cold, measured);
      const loadedBox = scaleInlineVideoBox(loaded, measured);
      expect(loadedBox.width - coldBox.width).toBe(0);
      expect(loadedBox.height - coldBox.height).toBe(0);
    }
  }
});

test("video load dimensions merge into file probes so a remount starts at the real portrait size", async () => {
  const dir = tempDir("pipi-video-probe-cache");
  const path = `${dir}/portrait.mp4`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path, "portrait video fixture");

  try {
    const probe = useFileProbe(() => path, () => false);
    rememberInlineVideoDimensions(path, 1080, 1920);

    expect(await until(() => probe()?.size !== undefined)).toBe(true);
    expect(probe()?.exists).toBe(true);
    expect(probe()?.size).toBeGreaterThan(0);
    expect(probe()?.width).toBe(1080);
    expect(probe()?.height).toBe(1920);

    const firstFrameDims = inlineVideoNaturalDims({ path });
    expect(firstFrameDims).toEqual({ width: 1080, height: 1920 });
    expect(inlineVideoFrameBox(firstFrameDims)).toEqual(inlineVideoFrameBox({ width: 1080, height: 1920 }));
    expect(inlineVideoFrameBox(firstFrameDims)).not.toEqual(inlineVideoFrameBox(undefined));
  } finally {
    await fs.unlink(path).catch(() => undefined);
    await removeTree(dir);
  }
}, 10000);

test("inlineVideoFrameBox preserves exact aspect ratio across standard and compact video shapes", () => {
  expect(inlineVideoFrameBox({ width: 2400, height: 1664 })).toEqual({ width: 490, height: 340 });
  expect(inlineVideoFrameBox({ width: 1600, height: 1200 })).toEqual({ width: 453, height: 340 });
  expect(inlineVideoFrameBox({ width: 1080, height: 1080 })).toEqual({ width: 340, height: 340 });
  expect(inlineVideoFrameBox({ width: 1080, height: 1920 })).toEqual({ width: 214, height: 380 });
  expect(inlineVideoFrameBox({ width: 1080, height: 2400 })).toEqual({ width: 171, height: 380 });
  expect(inlineVideoFrameBox({ width: 2560, height: 600 })).toEqual({ width: 520, height: 122 });

  const tiny = inlineVideoFrameBox({ width: 180, height: 120 });
  expect(Math.abs(tiny.width / tiny.height - 180 / 120)).toBeLessThan(0.02);

  expect(inlineVideoFrameBox(undefined, true)).toEqual({ width: 224, height: 126 });
  expect(inlineVideoFrameBox({ width: 2400, height: 1664 }, true)).toEqual({ width: 231, height: 160 });
  expect(inlineVideoFrameBox({ width: 1080, height: 1920 }, true)).toEqual({ width: 90, height: 160 });
});

test("useFileProbe with video mode extracts MP4 header dimensions before native load", async () => {
  const dir = tempDir("pipi-video-probe-mp4");
  const path = `${dir}/wide.mp4`;
  await fs.mkdir(dir, { recursive: true });
  const wideUrl = (await import("./dev/media-fixture-wide.mp4")).default;
  await fs.writeFile(path, new Uint8Array(await (await fetch(wideUrl)).arrayBuffer()));

  try {
    const probe = useFileProbe(() => path, () => "video");
    expect(await until(() => probe()?.width !== undefined)).toBe(true);
    expect(probe()?.exists).toBe(true);
    expect(probe()?.width).toBe(1920);
    expect(probe()?.height).toBe(1080);
    expect(inlineVideoNaturalDims({ path })).toEqual({ width: 1920, height: 1080 });
  } finally {
    await fs.unlink(path).catch(() => undefined);
    await removeTree(dir);
  }
}, 10000);
