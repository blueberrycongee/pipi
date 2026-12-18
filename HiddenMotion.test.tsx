import { expect, open, test } from "nsh/test";

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
}

const CHANNELS = ["o0", "s0", "y0", "o1", "s1", "y1", "o2", "s2", "y2"];
const changed = (a: Sample, b: Sample, channels: string[]) => channels.some((channel) => a.v[channel] !== b.v[channel]);
const moving = (samples: Sample[], channels: string[]) =>
  channels.some((channel) => new Set(samples.map((sample) => sample.v[channel])).size > 1);
const splitAtLastChange = (samples: Sample[], channels: string[]) => {
  let lastChange = -1;
  for (let i = 1; i < samples.length; i++) {
    if (changed(samples[i - 1], samples[i], channels)) lastChange = i;
  }
  return {
    activeSamples: samples.slice(0, Math.max(1, lastChange - 4)),
    staticTail: samples.slice(lastChange + 1),
  };
};

test("typing dots pause inside a hidden Keep-Alive Pip surface instead of spinning at 60fps", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "stream",
      "harness.pace": "50",
      "harness.trace": "300:15000",
      "harness.traceFilter": "typingdots",
    },
  });

  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "long typing probe");
  await app.submit("label:Message");
  await app.waitFor("id:pip-typing-bubble", { timeout: 8000 });
  await app.wait(500);

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("label:Conversation");
  await app.wait(1000);
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 20000 });

  const samples = (JSON.parse(app.storage()["harness.traceOut"]) as Sample[]).filter((sample) => sample.id.startsWith("typingdots:"));
  expect(samples.length).toBeGreaterThan(20);

  const { activeSamples, staticTail } = splitAtLastChange(samples, CHANNELS);

  expect(moving(activeSamples, CHANNELS)).toBe(true);
  expect(staticTail.length).toBeGreaterThan(8);
}, 30000);

test("the update card's indeterminate loop stops while its window is hidden", async () => {
  const update = {
    version: "0.3.0",
    notes: "Stability fixes.",
    bytes: 100_000_000,
    rate: 1000,
    unknownSize: true,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "pipi.prefs.v1": JSON.stringify({ autoDownloadUpdates: false }),
      "harness.update": JSON.stringify(update),
      "harness.trace": "300:15000",
      "harness.traceFilter": "updatecard",
    },
  });

  await app.waitFor("text:pipi 0.3.0 is available", { timeout: 8000 });
  await app.press("text:Update");
  await app.waitFor("text:Downloading pipi 0.3.0");
  await app.wait(1000);

  await app.setLifecycle("background");
  await app.wait(1200);
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 20000 });

  const channels = ["blob", "pipPos"];
  const samples = (JSON.parse(app.storage()["harness.traceOut"]) as Sample[]).filter((sample) => sample.id === "updatecard");
  expect(samples.length).toBeGreaterThan(20);
  const { activeSamples, staticTail } = splitAtLastChange(samples, channels);
  expect(moving(activeSamples, channels)).toBe(true);
  expect(staticTail.length).toBeGreaterThan(8);

  await app.setLifecycle("active");
  await app.wait(500);
}, 30000);
