import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const launch = (history: unknown[], locale = "en-US") =>
  open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale,
    clock: {},
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(history),
    },
  });

const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (ts: number) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

test("coding mode renders centered time dividers, suppresses <2s direct headers, shows >=2s headers, and reveals hover times", async () => {
  const now = new Date();
  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0).getTime();
  const laterToday = baseToday + 20 * 60_000; // +20m -> second divider ("09:20")

  const history = [
    { role: "user", content: "Quick question", timestamp: baseToday },
    { role: "assistant", content: [{ type: "text", text: "Quick direct reply." }], provider: "test", model: "test", timestamp: baseToday + 1200, stopReason: "stop" },
    { role: "user", content: "Slow question", timestamp: laterToday },
    { role: "assistant", content: [{ type: "text", text: "Slow direct reply." }], provider: "test", model: "test", timestamp: laterToday + 3200, stopReason: "stop" },
  ];

  const app: App = await launch(history);
  await app.waitFor("text:Slow direct reply.");

  // Two centered time dividers: "Today 09:00" and compact "09:20"
  expect(app.count("id:conversation-time-divider")).toBe(2);
  expect(app.texts()).toContain(`Today ${hhmm(baseToday)}`);
  expect(app.texts()).toContain(hhmm(laterToday));

  // Direct reply < 2s suppresses "Finished in...", >= 2s shows "Finished in 3 seconds"
  const finished = app.texts().filter((t) => t.startsWith("Finished in"));
  expect(finished).toEqual(["Finished in 3 seconds"]);

  // Hovering user bubble and assistant reply reveals exact clock times
  expect(app.count("id:user-message-time")).toBe(2);
  expect(app.count("id:reply-message-time")).toBe(2);
  await app.hover("label:Conversation >> text:Quick question");
  await app.wait(220);
  expect(app.viewStyle("id:user-message-time >> nth=0")?.opacity).toBeGreaterThan(0.8);
  await app.hover("label:Conversation >> text:Quick direct reply.");
  await app.wait(220);
  expect(app.viewStyle("id:reply-message-time >> nth=0")?.opacity).toBeGreaterThan(0.8);
});

test("legacy unstamped coding history omits time dividers and hover times without fabricating timestamps", async () => {
  const history = [
    { role: "user", content: "Legacy user message" },
    { role: "assistant", content: [{ type: "text", text: "Legacy assistant reply." }], provider: "test", model: "test", stopReason: "stop" },
  ];

  const app = await launch(history);
  await app.waitFor("text:Legacy assistant reply.");

  expect(app.count("id:conversation-time-divider")).toBe(0);
  expect(app.count("id:user-message-time")).toBe(0);
  expect(app.count("id:reply-message-time")).toBe(0);
});

test("Pip mode shows >=5s duration footnotes, merges Edited + duration on one line, toggles process details, and shows time in avatar card & menu", async () => {
  const now = new Date();
  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).getTime();
  const nextTurnAt = baseToday + 30 * 60_000;
  const thirdTurnAt = nextTurnAt + 30 * 60_000;

  const history = [
    // Turn 1: < 5s quick chat (0px extra footnote)
    { role: "user", content: "Hi Pip", timestamp: baseToday },
    { role: "assistant", content: [{ type: "text", text: "Hey there." }], provider: "test", model: "test", timestamp: baseToday + 2000, stopReason: "stop" },
    // Turn 2: >= 5s with tool details (clickable footnote toggles process)
    { role: "user", content: "Check files", timestamp: nextTurnAt },
    { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "{}" }], isError: false, timestamp: nextTurnAt + 5000 },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "r1", name: "read", arguments: { path: "package.json" } },
        { type: "text", text: "Checked package.json." },
      ],
      provider: "test",
      model: "test",
      timestamp: nextTurnAt + 12_000,
      stopReason: "stop",
    },
    // Turn 3: >= 5s AND edited -> single-line "Edited · Worked for 2m 18s"
    { role: "user", content: "Long summary", timestamp: thirdTurnAt },
    {
      role: "assistant",
      content: [{ type: "text", text: "Updated summary." }],
      provider: "test",
      model: "test",
      timestamp: thirdTurnAt + 138_000,
      stopReason: "stop",
      editKey: "sum",
      versions: [
        { content: "Initial summary.", at: thirdTurnAt + 10_000 },
        { content: "Updated summary.", at: thirdTurnAt + 138_000 },
      ],
    },
  ];

  const app = await launch(history);
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Updated summary.");

  // Time dividers: first + two >=15m same-day dividers
  expect(app.count("id:conversation-time-divider")).toBe(3);
  expect(app.texts()).toContain(`Today ${hhmm(baseToday)}`);
  expect(app.texts()).toContain(hhmm(nextTurnAt));
  expect(app.texts()).toContain(hhmm(thirdTurnAt));

  // Turn 1 (<5s) has no duration footnote; Turn 2 (12s) and Turn 3 (2m 18s) do
  expect(app.count("id:pip-turn-duration")).toBe(2);
  expect(app.texts()).toContain("Worked for 12s");
  expect(app.texts()).toContain("Worked for 2m 18s");

  // Merged Edited · Worked for 2m 18s stays on one horizontal line (same y)
  const editedBox = app.layout("id:pip-message-edited")!;
  const mergedDurationBox = app.layout("id:pip-turn-duration >> nth=1")!;
  expect(Math.abs(editedBox.y - mergedDurationBox.y)).toBeLessThanOrEqual(1);
  expect(editedBox.x + editedBox.width).toBeLessThan(mergedDurationBox.x);

  // Reserved bottom space: Turn 2's footnote does not overlap Turn 3's time divider below it
  const turn2DurationBox = app.layout("id:pip-turn-duration >> nth=0")!;
  const thirdDividerBox = app.layout("id:conversation-time-divider >> nth=2")!;
  expect(turn2DurationBox.y + turn2DurationBox.height).toBeLessThanOrEqual(thirdDividerBox.y);

  // Clicking Pip's duration footnote on Turn 2 toggles its process details
  expect(app.texts()).not.toContain("Read package.json");
  await app.press("id:pip-turn-duration >> nth=0");
  await app.waitFor("text:Read package.json");
  await app.press("id:pip-turn-duration >> nth=0");
  await app.waitUntil(() => !app.texts().includes("Read package.json"));

  // Clicking Pip's avatar reveals exact time inside PipStatusCard
  await app.press("id:pip-message-avatar >> nth=0");
  await app.waitFor("id:pip-status-card");
  expect(app.count("id:pip-status-time")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:pip-status-card") === 0);

  // Opening Pip message menu shows exact time in menu footer
  await app.hover("text:Hey there.");
  await app.waitFor("id:pip-message-actions >> nth=1");
  await app.press("id:pip-message-actions >> nth=1");
  await app.waitFor("id:pip-message-menu");
  expect(app.count("id:pip-menu-time")).toBe(1);
});

test("Pip mode localizes centered time dividers and merged duration footnotes in Chinese", async () => {
  const now = new Date();
  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).getTime();
  const nextTurnAt = baseToday + 20 * 60_000;

  const history = [
    { role: "user", content: "看看进度", timestamp: baseToday },
    { role: "assistant", content: [{ type: "text", text: "已经处理完。" }], provider: "test", model: "test", timestamp: baseToday + 12_000, stopReason: "stop" },
    { role: "user", content: "总结一下", timestamp: nextTurnAt },
    {
      role: "assistant",
      content: [{ type: "text", text: "最终总结。" }],
      provider: "test",
      model: "test",
      timestamp: nextTurnAt + 138_000,
      stopReason: "stop",
      editKey: "zh-sum",
      versions: [
        { content: "初稿总结。", at: nextTurnAt + 20_000 },
        { content: "最终总结。", at: nextTurnAt + 138_000 },
      ],
    },
  ];

  const app = await launch(history, "zh-Hans-CN");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:最终总结。");

  expect(app.texts()).toContain(`今天 ${hhmm(baseToday)}`);
  expect(app.texts()).toContain(hhmm(nextTurnAt));
  expect(app.texts()).toContain("用时 12 秒");
  expect(app.texts()).toContain("用时 2 分 18 秒");
  expect(app.texts()).toContain("已编辑");
});
