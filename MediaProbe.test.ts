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
