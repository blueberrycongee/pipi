import { writeFile } from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

// The window nobody is looking at spends nothing on being watched: every
// running loop freezes where it stands while `lifecycle()` is not "active",
// streaming deltas do not paint invisible frames, and the documents' disk
// watch pauses — each catching up in one step the frame the window comes back.
//
//   nsh test ForegroundGating.test.tsx

test("the dot matrix and the shared breath all freeze while the window is not in use", async () => {
  const app = await open("./dev/ForegroundGatingStage.tsx", {
    width: 640,
    height: 480,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  const sample = () => {
    const line = app.texts().find((text) => text.startsWith("S:"));
    const out: Record<string, string> = {};
    for (const pair of (line ?? "S:").slice(2).split(",")) {
      const [name, value] = pair.split("=");
      if (name && value) out[name] = value;
    }
    return out;
  };
  const collect = async (count: number, stepMs: number) => {
    const out: Record<string, string>[] = [];
    for (let i = 0; i < count; i++) {
      await app.wait(stepMs);
      out.push(sample());
    }
    return out;
  };
  /** Every sampled channel moves in the foreground; nothing moves while the window is away. */
  const movingChannels = (samples: Record<string, string>[]) =>
    Object.keys(samples[0] ?? {}).filter((name) => new Set(samples.map((s) => s[name])).size > 1).sort();

  await app.wait(400);
  const foreground = await collect(5, 130);
  expect(movingChannels(foreground)).toEqual(["breath", "control", "spinner"]);

  await app.setLifecycle("background");
  // Past the breath's short settle: every gated channel holds exactly one value —
  // while the ungated control proves the compositor itself is still running.
  await app.wait(700);
  const held = await collect(4, 150);
  expect(movingChannels(held)).toEqual(["control"]);

  await app.setLifecycle("active");
  await app.wait(300);
  const resumed = await collect(5, 130);
  expect(movingChannels(resumed)).toEqual(["breath", "control", "spinner"]);
});

test("the mascot's loops rest while the window is not in use and start again on its return", async () => {
  const app = await open("./dev/PipMoodStage.tsx", {
    width: 320,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  const events = () => {
    const line = app.texts().find((text) => text.startsWith("E:"));
    return (line ?? "E:").slice(2).split("|").filter(Boolean);
  };
  const sample = () => {
    const line = app.texts().find((text) => text.startsWith("S:"));
    return (line ?? "S:").slice(2);
  };
  const collect = async (count: number, stepMs: number) => {
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      await app.wait(stepMs);
      out.push(sample());
    }
    return out;
  };

  await app.press("id:mood-work");
  await app.wait(300);
  expect(new Set(await collect(4, 130)).size).toBeGreaterThan(1);

  await app.setLifecycle("background");
  await app.wait(150);
  expect(events().at(-1)).toBe("rest");
  expect(new Set(await collect(4, 150)).size).toBe(1);

  await app.setLifecycle("active");
  await app.wait(150);
  expect(events().some((event) => event === "start:work")).toBe(true);
  expect(new Set(await collect(4, 130)).size).toBeGreaterThan(1);
});

const pad = (length: number) => {
  let out = "";
  while (out.length < length) out += "and the stream goes on without a pause. ";
  return out.slice(0, length);
};

test("streamed deltas paint nothing while the window is not in use, and land in one flush on its return", async () => {
  const EARLY = "EARLYBIRD";
  const LATE = "LATEBIRD";
  const reply = `${EARLY} the answer begins here. ` + pad(740) + `${LATE} deep in the stream it lands. ` + pad(1500);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.pace": "100",
      "harness.reply": reply,
    },
  });
  const mentions = (text: string) => app.texts().some((line) => line.includes(text));

  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "write the long answer");
  await app.submit("label:Message");
  // Streaming renders as it always has while the window is in use.
  await app.waitUntil(() => mentions(EARLY), { timeout: 20000 });

  await app.setLifecycle("background");
  // ~40 more records stream in meanwhile: the transcript holds the late marker
  // long before this wait is over, and the run is nowhere near its end.
  await app.wait(4000);
  expect(mentions(LATE)).toBe(false);
  expect(mentions(EARLY)).toBe(true);

  await app.setLifecycle("active");
  await app.waitUntil(() => mentions(LATE), { timeout: 5000 });
});

test("the documents' disk watch pauses while the window is not in use and catches up on its return", async () => {
  const dir = tempDir("pipi-foreground");
  const path = `${dir}/plan.md`;
  const now = Date.now();
  const runningDaemonSession = {
    id: "s_foreground_poll",
    title: "Background build task",
    titleLocked: true,
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    initiator: "user",
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 5_000,
    lastActive: now - 1_000,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify({ [path]: "alpha seed\n" }),
      "harness.daemonSessions": JSON.stringify([runningDaemonSession]),
      "pipi.prefs.v1": JSON.stringify({ openTabs: [{ kind: "doc", ref: path }] }),
    },
  });
  const mentions = (text: string) => app.texts().some((line) => line.includes(text));

  await app.waitFor("text:What are we building?");
  await app.press("id:session-pill");
  await app.waitFor("id:session-pill-open-tabs");
  await app.press("id:session-pill-tab-0");
  await app.waitFor("label:Document");
  await app.waitUntil(() => mentions("alpha seed"), { timeout: 5000 });

  await app.setLifecycle("background");
  await writeFile(path, "omega rewrite\n");
  // Two full poll intervals pass with the file rewritten on disk.
  await app.wait(2600);
  expect(mentions("omega rewrite")).toBe(false);

  await app.setLifecycle("active");
  await app.waitUntil(() => mentions("omega rewrite"), { timeout: 5000 });
});
