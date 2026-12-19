import { expect, open, test } from "nsh/test";
import { decodeLumGrid, pixelDiff } from "./dev/frames";
import type { MotionSample } from "./ui/motion-trace";

test("live SMS bubbles enter once; recycled and historical bubbles land still", async () => {
  const app = await open("./dev/PipMotionStage.tsx", {
    width: 800, height: 520, platform: "macos", locale: "en-US", reducedMotion: false,
  });
  const checkMotion = async (action: string, moving: string[]) => {
    await app.waitUntil(() => Boolean(app.storage()[action]));
    const frames = JSON.parse(app.storage()[action]) as MotionSample[];
    const ids = [...new Set(frames.map(({ id }) => id))];
    const expected = action === "single" ? ["sent", "single#b0"] : ["reply#b0", "reply#b1", "sent"];
    for (const id of expected) {
      const samples = frames.filter((s) => s.id === id);
      expect(samples.length).toBeGreaterThan(3);
      expect(samples.at(-1)?.v.eo).toBe(1);
      if (moving.includes(id)) {
        expect(samples.some(({ v }) => v.eo > 0 && v.eo < 1 && v.es < 1)).toBe(true);
      } else {
        expect(samples.every(({ v }) => v.eo === 1 && v.es === 1)).toBe(true);
      }
    }
    expect(ids.filter((id) => frames.some((s) => s.id === id && s.v.eo < 1)).sort()).toEqual(moving);
  };
  const early = decodeLumGrid(await app.screenshot(), 2);
  await app.press("id:deliver");
  await app.waitUntil(() => app.count("id:pip-sms-bubble") === 2);
  await checkMotion("deliver", ["reply#b0", "reply#b1", "sent"]);
  const settled = decodeLumGrid(await app.screenshot(), 2);
  const half = settled.width / 2;
  expect(pixelDiff(early, settled, half, settled.width, 0, settled.height, 4)).toBeGreaterThan(0.001);
  expect(pixelDiff(early, settled, 0, half, 100, settled.height, 4)).toBeGreaterThan(0.001);
  for (const action of ["remount", "history"]) {
    await app.press(`id:${action}`);
    await app.waitUntil(() => app.count("id:pip-sms-bubble") === 2);
    const landed = decodeLumGrid(await app.screenshot(), 2);
    await checkMotion(action, []);
    await app.wait(400);
    const later = decodeLumGrid(await app.screenshot(), 2);
    expect(pixelDiff(landed, later, 0, later.width, 100, later.height, 4)).toBe(0);
  }
  const singleEarly = decodeLumGrid(await app.screenshot(), 2);
  await app.press("id:single");
  await app.waitUntil(() => app.count("id:pip-sms-bubble") === 1);
  await checkMotion("single", ["single#b0"]);
  const singleSettled = decodeLumGrid(await app.screenshot(), 2);
  expect(pixelDiff(singleEarly, singleSettled, 0, half, 100, settled.height, 4)).toBeGreaterThan(0.001);
});
