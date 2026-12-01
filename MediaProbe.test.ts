import * as fs from "fs/promises";
import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { useFileProbe } from "./views/Media";

async function until(pass: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (!pass()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

test("useFileProbe completion notifies only subscribers of that path", async () => {
  const dir = `/tmp/pipi-file-probe-${Date.now()}`;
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
    await fs.rmdir(dir).catch(() => undefined);
  }
}, 10000);
