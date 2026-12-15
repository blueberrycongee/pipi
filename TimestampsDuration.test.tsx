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

test("Pip mode hides duration footnotes, keeps Edited, and shows turn duration in the avatar card", async () => {
  const now = new Date();
  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).getTime();
  const nextTurnAt = baseToday + 30 * 60_000;
  const thirdTurnAt = nextTurnAt + 30 * 60_000;

  const history = [
    // Turn 1: < 5s quick chat
    { role: "user", content: "Hi Pip", timestamp: baseToday },
    { role: "assistant", content: [{ type: "text", text: "Hey there." }], provider: "test", model: "test", timestamp: baseToday + 2000, stopReason: "stop" },
    // Turn 2: >= 5s with tool details (the avatar card still opens the process)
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
    // Turn 3: >= 5s AND edited -> only the Edited footnote remains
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

  // Neither >=5s tail bubble renders a duration footnote; the edited bubble still renders Edited.
  expect(app.count("id:pip-turn-duration")).toBe(0);
  expect(app.texts().some((t) => t.startsWith("Worked for"))).toBe(false);
  expect(app.count("id:pip-message-edited")).toBe(1);
  expect(app.texts()).toContain("Edited");

  // Turn 2's message menu carries the exact time, its duration summary, and the process toggle.
  expect(app.count("id:pip-message-avatar")).toBe(0);
  expect(app.texts()).not.toContain("Read package.json");
  await app.rightClick("id:pip-sms-bubble >> nth=1");
  await app.waitFor("id:pip-message-menu");
  expect(app.count("id:pip-menu-time")).toBe(1);
  expect(app.count("id:pip-menu-turn-summary")).toBe(1);
  expect(app.texts()).toContain("Finished in 12 seconds · Read package.json");
  await app.press("id:pip-process-toggle");
  await app.waitFor("text:Read package.json");
  await app.rightClick("id:pip-sms-bubble >> nth=1");
  await app.waitFor("id:pip-message-menu");
  await app.press("id:pip-process-toggle");
  await app.waitUntil(() => !app.texts().includes("Read package.json"));

  // Opening Pip message menu via hover actions also shows exact time in menu footer.
  await app.hover("text:Hey there.");
  await app.waitFor("id:pip-message-actions >> nth=1");
  await app.press("id:pip-message-actions >> nth=1");
  await app.waitFor("id:pip-message-menu");
  expect(app.count("id:pip-menu-time")).toBe(1);
});

test("Pip mode localizes centered time dividers without duration footnotes in Chinese", async () => {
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
  expect(app.count("id:pip-turn-duration")).toBe(0);
  expect(app.texts()).not.toContain("用时 12 秒");
  expect(app.texts()).not.toContain("用时 2 分 18 秒");
  expect(app.texts()).toContain("已编辑");

  expect(app.count("id:pip-message-avatar")).toBe(0);
  await app.rightClick("id:pip-sms-bubble >> nth=0");
  await app.waitFor("id:pip-message-menu");
  expect(app.count("id:pip-menu-time")).toBe(1);
  expect(app.count("id:pip-menu-turn-summary")).toBe(1);
  expect(app.texts()).toContain("用时 12 秒");
});

test("coding user bubble reveals hover Fork button only on Pi engine and hides it on non-Pi engines", async () => {
  const now = Date.now();
  const history = [
    { role: "user", content: "Refactor the parser", timestamp: now - 60_000 },
    { role: "assistant", content: [{ type: "text", text: "Parser refactored." }], provider: "test", model: "test", timestamp: now - 50_000, stopReason: "stop" },
  ];

  // Pi engine renders user-message-fork hidden at rest and revealed on hover.
  const piApp = await launch(history);
  await piApp.waitFor("text:Parser refactored.");
  expect(piApp.count("id:user-message-fork")).toBe(1);
  expect(piApp.viewStyle("id:user-message-fork >> nth=0")?.opacity).toBeLessThan(0.1);
  await piApp.hover("label:Conversation >> text:Refactor the parser");
  await piApp.wait(220);
  expect(piApp.viewStyle("id:user-message-fork >> nth=0")?.opacity).toBeGreaterThan(0.8);

  // Non-Pi engine (Claude / ACP) never renders the Pi-only Fork button.
  const acpApp = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.agents": JSON.stringify(["pi", "claude"]),
      "pipi.prefs.v1": JSON.stringify({ defaultAgentId: "claude", onboardingCompleted: true }),
    },
  });
  await acpApp.waitFor("text:Ask Claude Code…");
  await acpApp.type("label:Message", "Check Claude bubble");
  await acpApp.submit("label:Message");
  await acpApp.waitFor("label:Conversation >> text:Check Claude bubble");
  await acpApp.waitFor("label:Conversation >> text:Here is the plan.", { timeout: 10_000 });
  expect(acpApp.count("id:user-message-fork")).toBe(0);
});

test("tail-truncated Pi history forks by stable entryId and hides Fork on unmapped live turns", async () => {
  const now = Date.now();
  const history = Array.from({ length: 6 }, (_, i) => [
    { role: "user", content: `Turn ${i} prompt`, timestamp: now - (12 - i * 2) * 60_000 },
    {
      role: "assistant",
      content: [{ type: "text", text: `Turn ${i} reply` }],
      provider: "test",
      model: "test",
      timestamp: now - (11 - i * 2) * 60_000,
      stopReason: "stop",
    },
  ]).flat();

  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(history),
      "harness.tailTurns": "2",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true }),
    },
  });
  await app.waitFor("text:Turn 5 reply");
  // Only the trailing 2 turns loaded (`Turn 4` and `Turn 5`), both carrying stable entryIds.
  expect(app.texts()).not.toContain("Turn 0 prompt");
  expect(app.count("id:user-message-fork")).toBe(2);

  // Sending a live turn while earlier history is still unloaded produces a row without an entryId:
  // its Fork button must stay hidden so a local ordinal can never fork an earlier turn.
  await app.type("id:composer-input", "Turn 6 live");
  await app.submit("id:composer-input");
  await app.waitFor("text:Turn 6 live");
  await app.waitFor("text:Here is the plan.", { timeout: 10_000 });
  expect(app.count("id:user-message-fork")).toBe(2);

  // Clicking Fork on the first visible historical bubble (`Turn 4`, local ordinal 0) must fork
  // to `Turn 4 prompt` by its stable entryId — never `Turn 0 prompt` at index 0.
  await app.press("id:user-message-fork >> nth=0");
  await app.waitUntil(() => app.value("id:composer-input") === "Turn 4 prompt", { timeout: 4000 });
});
