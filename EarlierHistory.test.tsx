import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// W6-1's seamless upward history paging, driven against byte-paged virtual
// session files held entirely in memory. No large-file disk reads, no sleeps
// whose outcome depends on a machine's timing.
//
//   nsh test EarlierHistory.test.tsx

const FILE_A = "/sessions/earlier-a.pipi-agent.jsonl";
const FILE_B = "/sessions/earlier-b.pipi-agent.jsonl";

type Probe = {
  file: string;
  first: string;
  rowCount: number;
  hasEarlier: boolean;
  state: "idle" | "loading" | "error";
  pending: number;
  passiveAttempts: number;
  reads: { path: string; maxBytes: number; endOffsetBytes?: number; minTurns?: number }[];
};

const openStage = (scenario: "success" | "manual" = "success", start: "end" | "top" = "end") =>
  open("./dev/EarlierHistoryStage.tsx", {
    width: 900,
    height: 760,
    platform: "macos",
    locale: "en-US",
    storage: { "earlier.scenario": scenario, ...(start === "top" ? { "earlier.start": "top" } : {}) },
  });

function probe(app: App): Probe {
  return JSON.parse(app.storage()["earlier.probe"] ?? "{}") as Probe;
}

async function waitProbe(app: App, ready: (probe: Probe) => boolean, timeout = 5000): Promise<Probe> {
  await app.waitUntil(() => ready(probe(app)), { timeout });
  return probe(app);
}

const turnOf = (text: string) => Number(/(?:a|b)-question (\d+)/.exec(text)?.[1] ?? -1);

async function waitForTranscriptA(app: App): Promise<Probe> {
  return waitProbe(app, (p) => p.file === FILE_A && /^a-question \d+$/.test(p.first) && p.rowCount > 0);
}

test("an idle truncated transcript has no always-on button, spinner, or reserved sentinel height", async () => {
  const app = await openStage("success", "top");
  const landed = await waitForTranscriptA(app);
  expect(landed.hasEarlier).toBe(true);
  expect(landed.state).toBe("idle");
  expect(app.count("text:Load earlier messages")).toBe(0);
  expect(app.count("id:earlier-history-loading")).toBe(0);
  expect(app.count("id:earlier-history-retry")).toBe(0);

  const first = app.layout(`id:stage-message-${landed.first.replace(/\s+/g, "-")}`);
  expect(first).toBeDefined();
  expect(first!.y).toBeLessThan(20);
  expect(first!.height).toBe(80);
}, 15000);

test("approaching the top silently pages upward until the real beginning retires the sentinel", async () => {
  const app = await openStage();
  let current = await waitForTranscriptA(app);
  expect(current.hasEarlier).toBe(true);
  let firstTurn = turnOf(current.first);
  expect(firstTurn).toBeGreaterThan(0);

  for (let page = 0; page < 8 && probe(app).hasEarlier !== false; page++) {
    const before = firstTurn;
    await (page === 0 ? app.scroll("label:Conversation", -600).catch(() => undefined) : app.press("id:stage-near-top"));
    await app.waitUntil(() => {
      const p = probe(app);
      return p.hasEarlier === false || turnOf(p.first) < before;
    }, { timeout: 4000 });
    current = probe(app);
    firstTurn = turnOf(current.first);
  }

  const exhausted = await waitProbe(app, (p) => p.hasEarlier === false && p.first === "a-question 0", 5000);
  expect(exhausted.state).toBe("idle");
  expect(exhausted.reads.length).toBeGreaterThan(3);
  expect(app.count("id:earlier-history-loading")).toBe(0);
  expect(app.count("id:earlier-history-retry")).toBe(0);
}, 30000);

test("prepending a page anchors the reference row instead of jumping to either end", async () => {
  const app = await openStage("manual");
  const landed = await waitForTranscriptA(app);
  const startTurn = turnOf(landed.first);
  await app.press("id:stage-near-top");
  await waitProbe(app, (p) => p.state === "loading" && p.pending === 1);

  const visible = app
    .texts()
    .filter((text) => /^a-question \d+$/.test(text))
    .sort((a, b) => turnOf(a) - turnOf(b));
  const referenceText = visible.find((text) => {
    const box = app.layout(`text:${text}`);
    return Boolean(box && !box.clipped && box.y >= 0 && box.y < 700);
  });
  expect(referenceText).toBeDefined();
  const before = app.layout(`text:${referenceText}`)!;
  expect(before.clipped).toBe(false);

  await app.press("id:stage-release-read");
  await waitProbe(app, (p) => turnOf(p.first) < startTurn && p.state === "idle");
  await app.waitUntil(() => Boolean(app.layout(`text:${referenceText}`) && !app.layout(`text:${referenceText}`)!.clipped));

  const after = app.layout(`text:${referenceText}`)!;
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);
  expect(after.y).toBeGreaterThanOrEqual(0);
  expect(after.y).toBeLessThan(700);
  expect(after.clipped).toBe(false);
}, 20000);

test("loading is lightweight, errors are sticky for passive paging, and explicit retry recovers", async () => {
  const app = await openStage("manual");
  const landed = await waitForTranscriptA(app);
  const startTurn = turnOf(landed.first);

  await app.press("id:stage-near-top");
  await waitProbe(app, (p) => p.state === "loading" && p.pending === 1);
  await app.press("id:stage-at-top");
  await app.waitFor("id:earlier-history-loading");
  expect(app.count("id:earlier-history-retry")).toBe(0);

  await app.press("id:stage-reject-read");
  await app.waitFor("id:earlier-history-retry");
  expect(app.count("id:earlier-history-loading")).toBe(0);
  const failed = await waitProbe(app, (p) => p.state === "error");
  const readsAtError = failed.reads.length;

  const attemptsAtError = failed.passiveAttempts;
  await app.press("id:stage-away-top");
  await app.press("id:stage-at-top");
  await waitProbe(app, (p) => p.passiveAttempts > attemptsAtError);
  expect(probe(app).reads.length).toBe(readsAtError);
  expect(probe(app).state).toBe("error");

  await app.press("id:earlier-history-retry");
  await app.waitFor("id:earlier-history-loading");
  expect(app.count("id:earlier-history-retry")).toBe(0);
  await waitProbe(app, (p) => p.state === "loading" && p.pending === 1);
  await app.press("id:stage-away-top");
  await app.press("id:stage-release-read");
  const recovered = await waitProbe(app, (p) => p.state === "idle" && turnOf(p.first) < startTurn);
  expect(recovered.hasEarlier).toBe(true);
  expect(app.count("id:earlier-history-loading")).toBe(0);
  expect(app.count("id:earlier-history-retry")).toBe(0);
}, 20000);

test("switching away from a loading or failed transcript never inherits its paging face", async () => {
  const loadingApp = await openStage("manual");
  await waitForTranscriptA(loadingApp);
  await loadingApp.press("id:stage-near-top");
  await waitProbe(loadingApp, (p) => p.state === "loading" && p.pending === 1);
  await loadingApp.press("id:stage-open-b");
  const landedB = await waitProbe(loadingApp, (p) => p.file === FILE_B && /^b-question \d+$/.test(p.first));
  expect(landedB.hasEarlier).toBe(true);
  expect(landedB.state).toBe("idle");
  expect(loadingApp.count("id:earlier-history-loading")).toBe(0);
  expect(loadingApp.count("id:earlier-history-retry")).toBe(0);
  await loadingApp.press("id:stage-release-read");

  const errorApp = await openStage("manual");
  await waitForTranscriptA(errorApp);
  await errorApp.press("id:stage-near-top");
  await waitProbe(errorApp, (p) => p.state === "loading" && p.pending === 1);
  await errorApp.press("id:stage-reject-read");
  await errorApp.waitFor("id:earlier-history-retry");
  await errorApp.press("id:stage-open-b");
  const recoveredB = await waitProbe(errorApp, (p) => p.file === FILE_B && /^b-question \d+$/.test(p.first));
  expect(recoveredB.hasEarlier).toBe(true);
  expect(recoveredB.state).toBe("idle");
  expect(errorApp.count("id:earlier-history-loading")).toBe(0);
  expect(errorApp.count("id:earlier-history-retry")).toBe(0);
}, 30000);
