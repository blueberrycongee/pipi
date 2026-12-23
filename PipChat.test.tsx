import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);
import wideImagePicture from "./dev/media-fixture-wide.png";
import wideVideoUrl from "./dev/media-fixture-wide.mp4";

/** The 308px right inspector (avatar, name, engine, PERSONA.md, watching, wechat, delete). */
async function openIdentity(app: App) {
  if (!app.shows("id:persona-inspector")) {
    await app.waitFor("id:persona-header-capsule");
    await app.press("id:persona-header-capsule");
    await app.waitFor("id:persona-inspector");
  }
  while (app.count("label:Dismiss") > 0) await app.press("label:Dismiss >> nth=0").catch(() => undefined);
  await app.waitUntil(() => app.count("id:toast-scale") === 0, { timeout: 1500 }).catch(() => undefined);
  await app.waitFor("id:agent-settings-tab");
}

// Pip (Personal Agent, persona: true) non-streaming IM interaction + avatar click-open live status:
//
//   nsh test PipChat.test.tsx
//
// Verifies that:
// 1. While Pip is thinking, calling tools, and streaming text, the main conversation stays clean
//    (no streaming half-sentences, no "Working" header, no tool log wall); each prose block lands
//    as a complete SMS bubble as soon as the block itself finishes.
// 2. A quiet active Pip avatar appears at the bottom; clicking it — never hovering — reveals a
//    compact real-time status card describing what Pip is doing right now.
// 3. When Pip finishes a turn, the complete messages stand as IM messages with Pip's avatar
//    (which shares the same click-open status card) and a quiet collapsed process disclosure.
// 4. Normal coding sessions remain 100% unchanged (streaming + live process rows).

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "stream", ...storage },
  });

const showsInChat = (app: App, text: string) => app.count(`label:Conversation >> text:${text}`) > 0;

/**
 * How the conversation runs — engine, model, thinking — lives in the unified
 * identity panel behind the capsule. Headless checks read the selected row's
 * medium type weight rather than native submenu checkmarks.
 */
const RUN_PANEL = "agent-settings-run-engine-panel";
const ENGINE_IDS: Record<string, string> = { Pi: "pi", "Claude Code": "claude", Codex: "codex" };
const MODEL_IDS: Record<string, string> = {
  Default: "default",
  "Claude Sonnet 4.5": "claude-sonnet-4-5",
  "Claude Haiku 4.5": "claude-haiku-4-5",
  "GPT-5.1": "gpt-5.1",
  "DeepSeek Chat": "deepseek-chat",
  "Claude Opus 4.6": "claude-opus-4-6",
  "Claude Sonnet 4.6": "claude-sonnet-4-6",
  "Claude Haiku 4.6": "claude-haiku-4-6",
};
const THINKING_LABELS = ["Off", "Minimal", "Low", "Medium", "High", "Max"];

function pickedWeight(app: App, selector: string): boolean {
  if (!app.count(selector)) return false;
  return Number(app.spanStyle(selector).fontWeight ?? 0) >= 500;
}

async function openRuns(app: App) {
  if (app.count(`id:${RUN_PANEL}`)) return;
  await openIdentity(app);
  await app.waitFor("id:agent-settings-engine-trigger");
  await app.press("id:agent-settings-engine-trigger");
  await app.waitFor(`id:${RUN_PANEL}`);
}

async function closeRuns(app: App) {
  if (app.count(`id:${RUN_PANEL}`)) {
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count(`id:${RUN_PANEL}`) === 0, { timeout: 1500 }).catch(() => undefined);
  }
  if (app.count("id:persona-inspector")) {
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:persona-inspector") === 0, { timeout: 1500 }).catch(() => undefined);
  }
}

/** The value checked in the shared engine panel: selected rows use the medium weight. */
function runValue(app: App, key: "engine" | "model" | "thinking"): string | undefined {
  if (key === "engine") {
    for (const [label, id] of Object.entries(ENGINE_IDS)) {
      if (app.accessibility(`id:agent-settings-run-engine-${id}`)?.selected === true) return label;
    }
    return undefined;
  }
  if (key === "model") {
    for (const [label, id] of Object.entries(MODEL_IDS)) {
      if (pickedWeight(app, `id:agent-settings-run-model-${id} >> text:${label}`)) return label;
    }
    return undefined;
  }
  // Since `049a2a2` the thinking control is the canvas-drawn EffortFader: no label spans
  // carry a font weight, so selection is read from the radio slots' accessibility state,
  // exactly like the engine rows above (same pattern as Persona.test.tsx).
  for (const label of THINKING_LABELS) {
    if (app.accessibility(`id:agent-settings-run-thinking-${label.toLowerCase()}`)?.selected === true) return label;
  }
  return undefined;
}

async function chooseRun(app: App, key: "engine" | "model" | "thinking", label: string) {
  await openRuns(app);
  if (key === "engine") {
    await app.press(`id:agent-settings-run-engine-${ENGINE_IDS[label]}`);
    await app.waitFor("id:agent-settings-run-apply");
    await app.press("id:agent-settings-run-apply");
    await app.waitUntil(() => app.count(`id:${RUN_PANEL}`) === 0, { timeout: 1500 }).catch(() => undefined);
    await openRuns(app);
  } else if (key === "model") {
    await app.press(`id:agent-settings-run-model-${MODEL_IDS[label]}`);
  } else {
    await app.press(`id:agent-settings-run-thinking-${label.toLowerCase()}`);
  }
  await app.waitUntil(() => runValue(app, key) === label);
}

const textVisible = (app: App, text: string) => {
  const box = app.layout(`text:${text}`);
  return Boolean(box && !box.hidden && !box.clipped);
};

test("the Welcome stage carries one radial StudioMat only until the first message lands", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:welcome-studio-mat");
  expect(app.count("id:welcome-studio-mat")).toBe(1);

  await app.type("label:Message", "welcome mat transcript probe");
  await app.submit("label:Message");
  await app.waitFor("text:welcome mat transcript probe");
  await app.waitUntil(() => app.count("id:welcome-studio-mat") === 0);
});

test("the Welcome StudioMat yields whenever a wallpaper is active", async () => {
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      wallpaper: {
        path: "/wallpapers/still.png",
        name: "still.png",
        width: 1600,
        height: 1000,
        adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
        kind: "image",
      },
    }),
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:composer-hero");
  expect(app.count("id:welcome-studio-mat")).toBe(0);
});

test("Pip delivers completed IM messages without streaming jitter, while avatar click reveals live status", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // Open Pip (persona: true) from its pinned sidebar row.
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  // Send a multi-step prompt (thinking + commentary + read/grep/bash/edit tools + streaming reply).
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan in steps");

  // While Pip is working: the quiet status label carries thinking/tool phases, and the iMessage
  // typing bubble appears only once Pip is writing. Sample frames through the whole run.
  await app.waitFor("id:pip-working-label");
  expect(app.count("id:pip-active-avatar")).toBe(0);
  let probedClickDuringRun = false;
  let sawLiveCard = false;
  let sawLivePhase = false;
  let sawThinkingLabelDuringRun = false;
  let sawWorkingLabelDuringRun = false;
  let sawTypingBubbleDuringRun = false;
  let sawTypingBubbleHitGeometry = false;
  let sawReadReceiptDuringRun = false;
  let sawToolWallDuringRun = false;
  let sawCommentaryDuringRun = false;
  let sawWorkingHeaderDuringRun = false;

  for (let elapsed = 0; elapsed < 60_000; elapsed += 16) {
    const stillRunning = !app.shows("label:Send");
    if (stillRunning) {
      if (app.shows("id:pip-typing-bubble")) {
        sawTypingBubbleDuringRun = true;
        const bubbleBox = app.layout("id:pip-typing-bubble");
        const labelBox = app.layout("id:pip-working-label");
        if (bubbleBox?.width === 56 && labelBox?.width === 56) sawTypingBubbleHitGeometry = true;
      }
      if (app.count("id:pip-working-label >> text:Thinking") > 0) sawThinkingLabelDuringRun = true;
      if (app.count("id:pip-working-label >> text:Working") > 0) sawWorkingLabelDuringRun = true;
      if (app.shows("id:sms-receipt")) sawReadReceiptDuringRun = true;
      if (app.count("id:turn-process-header") > 0) sawWorkingHeaderDuringRun = true;
      if (showsInChat(app, "Reading package.json")) sawToolWallDuringRun = true;
      if (showsInChat(app, "The list follows by hand. Let me check the tests before changing it.")) {
        sawCommentaryDuringRun = true;
      }
      if (!probedClickDuringRun && elapsed >= 600 && app.shows("id:pip-working-label")) {
        probedClickDuringRun = true;
        await app.hover("id:pip-working-label");
        await app.wait(300);
        expect(app.shows("id:pip-status-card")).toBe(false);
        await app.press("id:pip-working-label");
      }
      if (app.shows("id:pip-status-card")) {
        sawLiveCard = true;
        if (
          app.count("id:pip-status-card >> text:Thinking") > 0 ||
          app.count("id:pip-status-card >> text:Working") > 0 ||
          app.count("id:pip-status-card >> text:Writing reply") > 0
        ) {
          sawLivePhase = true;
        }
      }
    } else if (elapsed > 2000) {
      break;
    }
    await app.wait(16);
  }

  // Main chat stream stayed clean of process rows and half-written prose. Thinking and tool
  // work used the quiet label; completed commentary landed as soon as its own block finished.
  expect(sawThinkingLabelDuringRun).toBe(true);
  expect(sawWorkingLabelDuringRun).toBe(true);
  expect(sawTypingBubbleDuringRun).toBe(true);
  expect(sawTypingBubbleHitGeometry).toBe(true);
  expect(sawReadReceiptDuringRun).toBe(true);
  expect(sawWorkingHeaderDuringRun).toBe(false);
  expect(sawToolWallDuringRun).toBe(false);
  expect(sawCommentaryDuringRun).toBe(true);

  // Clicking the active Pip avatar surfaced the live status card with real-time state; hovering did not.
  expect(sawLiveCard).toBe(true);
  expect(sawLivePhase).toBe(true);

  // Once settled, the typing bubble disappears and every completed block stands as iMessage SMS
  // bubbles flush with the left stream edge (no redundant 1:1 left avatar). The stream itself
  // carries no process pill: steps stay hidden until opened from the bubble's message menu.
  await app.waitUntil(() => showsInChat(app, "Everything else is as it was, and the tests pass."), { timeout: 10_000 });
  expect(app.shows("id:pip-typing-bubble")).toBe(false);
  expect(app.count("id:pip-sms-bubble")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:pip-message-avatar")).toBe(0);
  expect(app.count("id:pip-active-avatar")).toBe(0);
  expect(app.count("id:pip-process-toggle")).toBe(0);
  expect(showsInChat(app, "The list follows by hand. Let me check the tests before changing it.")).toBe(true);

  // Opening a delivered bubble's message menu exposes the turn summary and process toggle.
  const tailBubble = `id:pip-sms-bubble >> nth=${app.count("id:pip-sms-bubble") - 1}`;
  await app.rightClick(tailBubble);
  await app.waitFor("id:pip-message-menu");
  expect(app.count("id:pip-menu-turn-summary")).toBe(1);
  expect(app.count("id:pip-process-toggle")).toBe(1);

  // Pressing Show process unfolds the process into the stream and closes the menu; reopening it folds the process back.
  await app.press("id:pip-process-toggle");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));
  await app.waitUntil(() => showsInChat(app, "View reasoning"));
  await app.rightClick(tailBubble);
  await app.waitFor("id:pip-message-menu");
  await app.press("id:pip-process-toggle");
  await app.waitUntil(() => !showsInChat(app, "View reasoning"));
});

test("1:1 Pip bubbles sit flush with the stream edge on desktop and compact viewports", async () => {
  const normal = "This compact reply carries enough words to fill the available bubble width, wrapping across several lines so the maximum-width constraint decides the bubble geometry rather than the intrinsic text width.";
  const codeLine = "const result = calculateSomethingWithAnIntentionallyLongCallName(alpha, beta, gamma, delta, epsilon, zeta, theta);";
  const history = JSON.stringify([
    { role: "user", content: "compact width probe", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: `${normal}\n\n\`\`\`ts\n${codeLine}\n\`\`\`` }], provider: "test", model: "test", timestamp: 2, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-sms-bubble");

  expect(app.count("id:pip-message-avatar")).toBe(0);
  const desktopConversation = app.layout("label:Conversation")!;
  const desktopNormal = app.layout("id:pip-sms-bubble >> nth=0")!;
  const desktopWide = app.layout("id:pip-sms-bubble >> nth=1")!;
  const desktopStageLeft = desktopConversation.x + 24 + Math.max(0, (desktopConversation.width - 48 - 864) / 2);
  expect(Math.abs(desktopNormal.x - desktopStageLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopWide.x - desktopStageLeft)).toBeLessThanOrEqual(1);

  await app.setViewport(390, 844);
  await app.wait(80);
  expect(app.count("id:pip-message-avatar")).toBe(0);
  const conversation = app.layout("label:Conversation")!;
  const normalBubble = app.layout("id:pip-sms-bubble >> nth=0")!;
  const wideBubble = app.layout("id:pip-sms-bubble >> nth=1")!;
  const columnWidth = conversation.width - 48;

  expect(Math.abs(normalBubble.x - (conversation.x + 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(wideBubble.x - (conversation.x + 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(normalBubble.width - columnWidth * 0.84)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(wideBubble.width - (columnWidth * 0.9 - 12))).toBeLessThanOrEqual(1.5);
  expect(normalBubble.hidden).toBe(false);
  expect(normalBubble.clipped).toBe(false);
  expect(textVisible(app, normal)).toBe(true);

  await app.setViewport(1180, 1100);
  await app.wait(80);
  expect(app.count("id:pip-message-avatar")).toBe(0);
  const restoredNormal = app.layout("id:pip-sms-bubble >> nth=0")!;
  const restoredWide = app.layout("id:pip-sms-bubble >> nth=1")!;
  expect(Math.abs(restoredNormal.x - desktopStageLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(restoredWide.x - desktopStageLeft)).toBeLessThanOrEqual(1);
});

test("1:1 Pip media rows leave no outer avatar or indent behind on desktop or compact viewports", async () => {
  const presentedDetails = {
    pipiMedia: true,
    title: "Generated deliverables",
    items: [
      { path: "icon.png", kind: "image", title: "App icon", caption: "1024x1024 PNG" },
      { path: "assets/brand/dmg-background@2x.png", kind: "image", title: "Background artwork" },
    ],
  };
  const history = JSON.stringify([
    { role: "user", content: "show compact media", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_media", name: "present_files", arguments: { files: [{ path: "icon.png" }, { path: "assets/brand/dmg-background@2x.png" }] } }],
      provider: "test",
      model: "test",
      timestamp: 2,
      stopReason: "toolUse",
    },
    { role: "toolResult", toolCallId: "call_media", toolName: "present_files", content: [{ type: "text", text: JSON.stringify(presentedDetails) }], details: presentedDetails, isError: false, timestamp: 3 },
    { role: "assistant", content: [], provider: "test", model: "test", timestamp: 4, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:media-gallery >> nth=0");

  expect(app.count("id:pip-message-avatar")).toBe(0);
  const desktopConversation = app.layout("label:Conversation")!;
  const desktopMedia = app.layout("id:media-gallery >> nth=0")!;
  const desktopStageLeft = desktopConversation.x + 24 + Math.max(0, (desktopConversation.width - 48 - 864) / 2);
  expect(Math.abs(desktopMedia.x - desktopStageLeft)).toBeLessThanOrEqual(1);

  await app.setViewport(390, 844);
  await app.wait(80);
  expect(app.count("id:pip-message-avatar")).toBe(0);
  const conversation = app.layout("label:Conversation")!;
  const media = app.layout("id:media-gallery >> nth=0")!;
  expect(Math.abs(media.x - (conversation.x + 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(media.width - (conversation.width - 48))).toBeLessThanOrEqual(1);
  expect(media.hidden).toBe(false);
  expect(media.clipped).toBe(false);
});

test("1:1 Pip process rows keep only their light border indent on desktop and compact viewports", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("text:Everything else is as it was, and the tests pass.", { timeout: 20_000 });

  const tailBubble = `id:pip-sms-bubble >> nth=${app.count("id:pip-sms-bubble") - 1}`;
  await app.rightClick(tailBubble);
  await app.waitFor("id:pip-message-menu");
  await app.press("id:pip-process-toggle");
  await app.waitFor("text:View reasoning", { timeout: 10_000 });

  expect(app.count("id:pip-message-avatar")).toBe(0);
  const desktopBubble = app.layout(tailBubble)!;
  const desktopReasoning = app.layout("text:View reasoning")!;
  expect(desktopReasoning.x - desktopBubble.x).toBeGreaterThanOrEqual(0);
  expect(desktopReasoning.x - desktopBubble.x).toBeLessThan(20);

  await app.setViewport(390, 844);
  await app.wait(80);
  expect(app.count("id:pip-message-avatar")).toBe(0);
  const conversation = app.layout("label:Conversation")!;
  const reasoning = app.layout("text:View reasoning")!;
  expect(reasoning.x - (conversation.x + 24)).toBeGreaterThanOrEqual(0);
  expect(reasoning.x - (conversation.x + 24)).toBeLessThan(20);
  expect(reasoning.hidden).toBe(false);
  expect(reasoning.clipped).toBe(false);
});

test("compact Pip working footer drops its avatar column while the status stays one press away", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.setViewport(390, 844);

  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("id:pip-typing-bubble", { timeout: 20_000 });

  expect(app.count("id:pip-active-avatar")).toBe(0);
  const footer = app.layout("id:pip-working-footer")!;
  const label = app.layout("id:pip-working-label")!;
  const typing = app.layout("id:pip-typing-bubble")!;
  expect(Math.abs(label.x - footer.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(typing.x - footer.x)).toBeLessThanOrEqual(1);
  expect(typing.hidden).toBe(false);
  expect(typing.clipped).toBe(false);

  await app.press("id:pip-working-label");
  await app.waitFor("id:pip-status-card");
  await app.keyboard.press("escape");
  await app.waitUntil(() => showsInChat(app, "Everything else is as it was, and the tests pass."), { timeout: 20_000 });
  expect(app.count("id:pip-message-avatar")).toBe(0);
});

test("a mistaken bare protocol ending after real Pip messages never renders or reaches the sidebar", async () => {
  const app = await launch({ "harness.reply": "<no-reply/>" });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  for (const prompt of ["使用 Devinswe2.1 记得是 2.1", "这是免费的"]) {
    await app.type("label:Message", prompt);
    await app.submit("label:Message");
    await app.waitFor(`text:${prompt}`);
    await app.waitUntil(() => app.shows("label:Send"), { timeout: 10_000 });
  }

  expect(showsInChat(app, "使用 Devinswe2.1 记得是 2.1")).toBe(true);
  expect(showsInChat(app, "这是免费的")).toBe(true);
  expect(app.count("id:pip-sms-bubble")).toBe(0);
  expect(app.texts().some((text) => text.includes("<no-reply"))).toBe(false);
  expect(app.count("id:sidebar-pip >> text:<no-reply/>")).toBe(0);

  // Switching away and back reloads the settled history rather than the live stream:
  // the replay path is clean too, so neither the conversation nor the shelf picks it up.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("label:Conversation");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:这是免费的");
  expect(app.count("id:pip-sms-bubble")).toBe(0);
  expect(app.texts().some((text) => text.includes("<no-reply"))).toBe(false);
  expect(app.count("id:sidebar-pip >> text:<no-reply/>")).toBe(0);
});

test("Pip click card stays free of duplicate child session chips and error notices never vanish; normal coding sessions keep streaming", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip_1",
        title: "Pip",
        titleLocked: true,
        persona: true,
        cwd: "/Users/pip/.pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 60_000,
        lastActive: now - 5_000,
      },
      {
        id: "s_child_live",
        title: "Refactor login module",
        titleLocked: true,
        parentId: "s_pip_1",
        cwd: "/Users/pip/code/pipi",
        agentId: "claude",
        agentName: "Claude Code",
        driver: "claude",
        runtimeMode: "full-access",
        status: "working",
        unread: false,
        loaded: true,
        depth: 1,
        createdAt: now - 30_000,
        lastActive: now - 1_000,
      },
    ]),
  });

  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  // Send a message that errors out ("outage") so the conversation opens and we test error delivery + waiting child session.
  await app.type("label:Message", "trigger outage");
  await app.submit("label:Message");
  await app.waitUntil(() => showsInChat(app, "The model returned an error"), { timeout: 20_000 });
  await app.press("text:The model returned an error");
  expect(showsInChat(app, "529 overloaded")).toBe(true);

  // Even after Pip's turn settled, the active child session keeps Pip's working status row alive at the bottom.
  await app.waitFor("id:pip-working-label");
  expect(app.count("id:pip-active-avatar")).toBe(0);
  await app.waitFor("id:pip-waiting-label");
  expect(app.shows("id:pip-typing-bubble")).toBe(false);
  expect(app.count("id:pip-working-label >> text:Waiting on 1 session")).toBeGreaterThan(0);
  await app.wait(200);
  const waitingLayout = app.layout("id:pip-working-label")!;
  const workingRowLayout = app.layout("id:pip-working-row")!;
  expect(waitingLayout.width).toBeLessThan(workingRowLayout.width / 2);
  expect(waitingLayout.x + waitingLayout.width).toBeLessThan(workingRowLayout.x + workingRowLayout.width - 32);
  for (let elapsed = 0; elapsed < 2000; elapsed += 16) {
    await app.wait(16);
    expect(app.layout("id:pip-working-label")).toEqual(waitingLayout);
    expect(app.viewStyle("id:pip-working-row")?.opacity).toBe(1);
  }
  await app.hover("id:pip-working-label");
  await app.wait(300);
  expect(app.shows("id:pip-status-card")).toBe(false);
  await app.press("id:pip-working-label");
  await app.waitFor("id:pip-status-card");
  expect(app.count("id:pip-status-card >> text:Waiting on 1 session")).toBeGreaterThan(0);
  expect(app.count("id:pip-status-card >> text:Refactor login module")).toBe(0);
  expect(app.count("id:pip-status-child-s_child_live")).toBe(0);
  await app.press("id:pip-working-label");
  await app.waitUntil(() => !app.shows("id:pip-status-card"));

  // Switch back to a normal coding session and verify full streaming + process header remain unchanged.
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("text:Working");
  await app.waitUntil(() => showsInChat(app, "Reading package.json"), { timeout: 15_000 });
});

test("Pip status card keeps a long command concise, truncated, and click-only", async () => {
  const app = await launch({ "harness.pace": "0" });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "run long-command");
  await app.submit("label:Message");
  await app.waitFor("id:pip-working-label");
  expect(app.count("id:pip-active-avatar")).toBe(0);

  await app.hover("id:pip-working-label");
  await app.wait(300);
  expect(app.shows("id:pip-status-card")).toBe(false);

  await app.press("id:pip-working-label");
  await app.waitFor("id:pip-status-card");
  expect(app.count("id:pip-status-card >> text:Running node")).toBe(1);
  expect(app.count("id:pip-status-card >> text:JSON.parse")).toBe(0);

  const card = app.layout("id:pip-status-card")!;
  const detail = app.layout("id:pip-status-detail")!;
  expect(card.width).toBeLessThanOrEqual(272);
  expect(detail.x + detail.width).toBeLessThanOrEqual(card.x + card.width);
  expect(detail.height).toBeLessThanOrEqual(18);
});

test("a 1:1 persona question sits flush with the stream edge without an avatar column", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:persona-question-bubble");
  expect(app.count("id:persona-question-avatar")).toBe(0);
  const desktopConversation = app.layout("label:Conversation")!;
  const desktopBubble = app.layout("id:persona-question-bubble")!;
  const desktopStageLeft = desktopConversation.x + 24 + Math.max(0, (desktopConversation.width - 48 - 864) / 2);
  expect(Math.abs(desktopBubble.x - desktopStageLeft)).toBeLessThanOrEqual(1);

  await app.setViewport(390, 844);
  await app.wait(80);
  expect(app.count("id:persona-question-avatar")).toBe(0);
  const conversation = app.layout("label:Conversation")!;
  const bubble = app.layout("id:persona-question-bubble")!;
  const form = app.layout("id:persona-question-bubble >> id:question-form")!;
  expect(Math.abs(bubble.x - (conversation.x + 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(bubble.width - (conversation.width - 48))).toBeLessThanOrEqual(1);
  expect(bubble.hidden).toBe(false);
  expect(bubble.clipped).toBe(false);
  expect(form.hidden).toBe(false);
  expect(form.clipped).toBe(false);

  await app.setViewport(1180, 1100);
  await app.wait(80);
  expect(app.count("id:persona-question-avatar")).toBe(0);
  expect(app.shows("id:persona-question-bubble")).toBe(true);
});

test("a persona question arrives in the message stream while the composer stays usable", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:question-form");
  await app.wait(220);

  // The card is a left-aligned conversation bubble, not a composer takeover, and it carries no engine nameplate.
  expect(app.count("label:Conversation >> id:question-form")).toBe(1);
  expect(app.count("id:composer-docked >> id:question-form")).toBe(0);
  expect(app.count("id:persona-question-bubble")).toBe(1);
  expect(app.count("id:persona-question-bubble >> text:Antigravity")).toBe(0);
  expect(app.count("id:question-to-draft")).toBe(0);
  expect(app.count("id:persona-question-bubble >> text:1 / 2")).toBe(1);

  // At the followed tail it is fully in view above a still-visible message bar.
  const card = app.layout("id:persona-question-bubble");
  const bar = app.layout("id:composer-message-bar");
  expect(card).toBeTruthy();
  expect(bar).toBeTruthy();
  expect(card!.clipped).toBe(false);
  expect(bar!.clipped).toBe(false);
  expect(card!.y + card!.height).toBeLessThanOrEqual(bar!.y + 1);

  // While the composer owns keyboard focus, plain digits type into it instead of picking answers.
  await app.keyboard.press("1");
  expect(app.value("label:Message")).toBe("1");
  await app.wait(180);
  expect(app.texts()).not.toContain("Which toppings do you want?");
  await app.keyboard.press("backspace");
  expect(app.value("label:Message")).toBe("");

  // The stepped pager moves freely between questions.
  await app.press("label:Next question");
  await app.waitFor("text:Which toppings do you want?");
  await app.press("label:Previous question");
  await app.waitFor("text:Which fruit should we use for the recipe?");

  // Options, Other…, step advance and submission all work from the bubble.
  await app.press("text:Other…");
  await app.type("label:Custom answer for Which fruit should we use for the recipe?", "Mango");
  await app.press("id:question-next");
  await app.waitFor("text:Which toppings do you want?");
  await app.press("text:Honey");

  // Enter in the focused composer remains the composer's key; it does not submit the form early.
  await app.type("id:composer-input", "");
  await app.keyboard.press("enter");
  expect(app.shows("id:question-form")).toBe(true);

  await app.press("id:question-submit");
  await app.waitFor('text:Answers received: {"q1_other":"Mango","q2":["1"]}');
  expect(app.texts()).toContain("Which fruit should we use for the recipe?: Mango\nWhich toppings do you want?: Honey");
  await app.waitUntil(() => !app.shows("id:question-form"));
  expect(app.count("id:persona-question-bubble")).toBe(0);

  // Skipping is the same clean end: no modal, no takeover residue, just the agent's reply.
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:question-form");
  await app.press("id:question-skip");
  await app.waitFor("text:Question declined.");
  await app.waitUntil(() => !app.shows("id:question-form"));
  expect(app.count("id:persona-question-bubble")).toBe(0);
}, 30000);

test("Pip SMS bubbles display malformed strong emphasis edge whitespace as bold text", async () => {
  const reply = [
    "Here are the directions:",
    "",
    "4. ** prototype 方向**",
    "5. **release 计划 **",
    "6. ** final 验收 **",
  ].join("\n");
  const app = await launch({
    "harness.scenario": "history",
    "harness.history": JSON.stringify([
      { role: "user", content: "show malformed emphasis", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: reply }], provider: "test", model: "test", timestamp: 2, stopReason: "stop" },
    ]),
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => showsInChat(app, "Here are the directions:"));

  expect(showsInChat(app, "** prototype 方向**")).toBe(false);
  expect(showsInChat(app, "**release 计划 **")).toBe(false);
  expect(showsInChat(app, "** final 验收 **")).toBe(false);
  expect(showsInChat(app, "prototype 方向")).toBe(true);
  expect(showsInChat(app, "release 计划")).toBe(true);
  expect(showsInChat(app, "final 验收")).toBe(true);
});

test("Pip SMS bubbles render issue-8 tables as cells in both exact and lazy-list forms", async () => {
  const table = [
    "| 模块 | 工作内容 | 产物 | 状态 |",
    "| --- | --- | --- | --- |",
    "| 网页 | 提取正文 | `web` | 待处理 |",
    "| 表格 | 读取工作簿 | `sheet` | 待处理 |",
  ].join("\n");
  const exact = ["### 分工", "", "以下是本次任务的分工。", "", table].join("\n");
  const lazyList = ["- 以下是本次任务的分工。", table].join("\n");
  const app = await launch({
    "harness.scenario": "history",
    "harness.history": JSON.stringify([
      { role: "user", content: "show markdown tables", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: exact }], provider: "test", model: "test", timestamp: 2, stopReason: "stop" },
      { role: "assistant", content: [{ type: "text", text: lazyList }], provider: "test", model: "test", timestamp: 3, stopReason: "stop" },
    ]),
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("text:模块") >= 2 && app.count("text:sheet") >= 2);

  // The regression rendered the header, delimiter and rows as one prose line
  // carrying literal pipes. In a table the pipes and delimiter row have no text
  // node at all; headers and cells are separate layout boxes.
  const allText = app.texts().join("\n");
  expect(allText).not.toContain("| --- |");
  expect(allText).not.toContain("| 模块 |");
  expect(app.count("text:模块")).toBe(2);
  expect(app.count("text:工作内容")).toBe(2);
  expect(app.count("text:网页")).toBe(2);
  expect(app.count("text:web")).toBe(2);
  expect(app.count("text:sheet")).toBe(2);

  const firstHeader = app.layout("text:模块 >> nth=0")!;
  const secondHeader = app.layout("text:工作内容 >> nth=0")!;
  expect(Math.abs(firstHeader.y - secondHeader.y)).toBeLessThanOrEqual(1);
  // Since `7a2f8fe` table columns size by content instead of the old uniform 96px floor:
  // narrow CJK headers stay compact (the 48-64px range `ProseTable.test.tsx` pins down),
  // so the column pitch must sit inside that compact band rather than beyond 90px.
  expect(secondHeader.x - firstHeader.x).toBeGreaterThanOrEqual(48);
  expect(secondHeader.x - firstHeader.x).toBeLessThan(96);
  expect(secondHeader.x).toBeGreaterThanOrEqual(firstHeader.x + firstHeader.width);
  expect(firstHeader.width).toBeGreaterThanOrEqual(20);

  const lazyHeader = app.layout("text:模块 >> nth=1")!;
  expect(lazyHeader.hidden).toBe(false);
  expect(lazyHeader.clipped).toBe(false);
  const inlineCode = app.spanStyle("text:web >> nth=0");
  expect(inlineCode.fontFamily).toContain("monospace");
});

test("inline media cards stay inside their Pip bubbles in the main pane and a narrow split", async () => {
  const tmpDir = tempDir("pipi-pip-video");
  await fs.mkdir(tmpDir, { recursive: true });
  const videoPath = `${tmpDir}/skybreaker-final.mp4`;
  const imagePath = `${tmpDir}/wide-diagram.png`;
  const audioPath = `${tmpDir}/voice-note.wav`;
  await fs.writeFile(videoPath, new Uint8Array(await (await fetch(wideVideoUrl)).arrayBuffer()));
  await fs.writeFile(imagePath, new Uint8Array(await (await fetch(wideImagePicture.url)).arrayBuffer()));
  await fs.writeFile(audioPath, "voice note fixture");
  const reply = [
    `Here is the final cut: [skybreaker-final.mp4](${videoPath})`,
    `Here is the wide shot: ![Wide diagram](${imagePath})`,
    `Here is the voice note: [voice-note.wav](${audioPath})`,
  ].join("\n\n");

  try {
    const app = await launch({ "harness.reply": reply });
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Hey, I'm Pip.");
    await app.type("label:Message", "show inline media");
    await app.submit("label:Message");
    for (const card of ["media-video-card", "media-image-card", "media-audio-card"]) {
      await app.waitFor(`id:${card}`, { timeout: 10_000 });
    }
    await app.wait(100);

    const expectInsideBubble = (target: App, scope: string, card: string) => {
      const mediaSelector = `${scope}id:${card}`;
      const bubbleSelector = `${scope}id:pip-sms-bubble`;
      const media = target.layout(mediaSelector)!;
      expect(media).toBeTruthy();
      const bubbleCount = target.count(bubbleSelector);
      const bubbles = Array.from({ length: bubbleCount }, (_, index) => target.layout(`${bubbleSelector} >> nth=${index}`)).filter((box) => box !== null);
      const bubble = bubbles
        .filter((box) => media.y >= box.y - 0.5 && media.y + media.height <= box.y + box.height + 0.5)
        .sort((a, b) => a.height - b.height)[0];
      expect(bubble).toBeTruthy();
      expect(media.x).toBeGreaterThanOrEqual(bubble!.x + 13.5);
      expect(media.x + media.width).toBeLessThanOrEqual(bubble!.x + bubble!.width - 13.5);
    };

    const expectVideoControlsInside = (target: App, scope: string) => {
      const media = target.layout(`${scope}id:media-video-card`)!;
      const frame = target.layout(`${scope}id:media-video-frame`)!;
      expect(frame).toBeTruthy();
      expect(Math.abs(frame.width - media.width)).toBeLessThanOrEqual(2.5);
      expect(media.width).toBeLessThanOrEqual(520);
      expect(media.width).toBeGreaterThan(0);
      const ratio = frame.height / frame.width;
      expect(ratio).toBeGreaterThan(0.54);
      expect(ratio).toBeLessThan(0.59);
      for (const selector of ["label:Play", "label:Seek video", "label:Mute", "label:Expand", "label:Show in Finder"]) {
        const control = target.layout(`${scope}id:media-video-card >> ${selector}`);
        expect(control).toBeTruthy();
        expect(control!.x).toBeGreaterThanOrEqual(media.x - 0.5);
        expect(control!.x + control!.width).toBeLessThanOrEqual(media.x + media.width + 0.5);
      }
    };

    const expectAllCards = (target: App, scope: string) => {
      for (const card of ["media-video-card", "media-image-card", "media-audio-card"]) {
        expectInsideBubble(target, scope, card);
      }
      expectVideoControlsInside(target, scope);
    };

    expectAllCards(app, "");

    const splitApp = await launch({ "harness.reply": reply });
    await splitApp.waitFor("text:What are we building?");
    await splitApp.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
    await splitApp.waitFor("id:split-drop-right");
    await splitApp.drop();
    await splitApp.waitFor("id:split-pane");
    await splitApp.waitFor("id:split-pane >> text:Hey, I'm Pip.");
    await splitApp.type("id:split-composer-input", "show inline media");
    await splitApp.press("id:split-send");
    for (const card of ["media-video-card", "media-image-card", "media-audio-card"]) {
      await splitApp.waitFor(`id:split-pane >> id:${card}`, { timeout: 10_000 });
    }
    await splitApp.wait(100);
    expectAllCards(splitApp, "id:split-pane >> ");
  } finally {
    await fs.unlink(videoPath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 120000);

test("a live edited badge appears inline without moving the bubble or the next row", async () => {
  const history = [
    ...Array.from({ length: 13 }, (_, i) => [
      { role: "user", content: `edit jump question ${i}`, timestamp: i * 10 + 1 },
      { role: "assistant", content: [{ type: "text", text: `edit jump answer ${i}` }], provider: "test", model: "test", timestamp: i * 10 + 2, stopReason: "stop" },
    ]).flat(),
    { role: "user", content: "keep this answer current", timestamp: 200 },
    { role: "assistant", content: [{ type: "text", text: "Original" }], provider: "test", model: "test", timestamp: 201, stopReason: "stop", editKey: "live-edit" },
  ];
  const app = await launch({
    "harness.scenario": "history",
    "harness.history": JSON.stringify(history),
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Original");
  await app.wait(300);

  const prompt = "trigger edit-after=live-edit|Original|Updated";
  await app.type("label:Message", prompt);
  await app.submit("label:Message");
  await app.waitFor("text:Here is the plan.", { timeout: 10_000 });
  await app.waitUntil(() => app.shows("label:Send"), { timeout: 10_000 });
  await app.wait(500);
  expect(app.count("id:pip-message-edited")).toBe(0);

  const targetBeforeEdit = app.layout("text:Original")!;
  const nextBeforeEdit = app.layout(`text:${prompt}`)!;
  const bubbleCountBeforeEdit = app.count("id:pip-sms-bubble");
  let blankFrames = 0;
  let countChanged = false;
  let sawEdited = false;
  for (let elapsed = 0; elapsed < 2_000; elapsed += 16) {
    if (app.count("id:pip-sms-bubble") !== bubbleCountBeforeEdit) countChanged = true;
    if (app.count("text:Original") + app.count("text:Updated") === 0) blankFrames++;
    if (app.count("id:pip-message-edited") > 0) {
      sawEdited = true;
      break;
    }
    await app.wait(16);
  }
  expect(sawEdited).toBe(true);
  expect(blankFrames).toBe(0);
  expect(countChanged).toBe(false);
  await app.wait(100);

  const targetAfterEdit = app.layout("text:Updated")!;
  const nextAfterEdit = app.layout(`text:${prompt}`)!;
  const edited = app.layout("id:pip-message-edited")!;
  expect(targetAfterEdit.height).toBe(targetBeforeEdit.height);
  expect(Math.abs(targetAfterEdit.y - targetBeforeEdit.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(nextAfterEdit.y - nextBeforeEdit.y)).toBeLessThanOrEqual(0.5);
  expect(edited.height).toBe(14);
  const targetTextBottom = targetAfterEdit.y + targetAfterEdit.height;
  expect(edited.y - targetTextBottom).toBeGreaterThanOrEqual(8);
  expect(edited.y - targetTextBottom).toBeLessThanOrEqual(10.5);
});

test("message_edit shimmers over the original bubble, then reveals the replacement without residual animation", async () => {
  const history = [
    { role: "user", content: "keep this answer current", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Original" }], provider: "test", model: "test", timestamp: 2, stopReason: "stop", editKey: "live-edit" },
  ];
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify(history) });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Original");
  await app.wait(200);

  const prompt = '<pipi-message from="s_child" title="Child" agent="Pi" status="idle">\nedit-target=live-edit|Original|Updated\n</pipi-message>';
  await app.paste("label:Message", { text: prompt });
  await app.submit("label:Message");

  await app.waitFor("id:pip-message-editing-shimmer", { timeout: 10_000 });
  expect(textVisible(app, "Original")).toBe(true);
  expect(textVisible(app, "Updated")).toBe(false);

  await app.waitFor("text:Updated", { timeout: 10_000 });
  await app.waitUntil(() => app.count("id:pip-message-editing-shimmer") === 0, { timeout: 3000 });
  expect(textVisible(app, "Updated")).toBe(true);
  await app.wait(620);
  expect(app.count("id:pip-message-edit-reveal-shimmer")).toBe(0);
  await app.waitFor("id:pip-message-edited");
  expect(app.layout("id:pip-message-edited")?.height).toBe(14);
});

test("edited Pip messages expand older versions inline above the latest bubble without moving Edited", async () => {
  const versions = [
    { content: "## Version one\n\nFirst progress version with enough words to wrap into a compact bubble.", at: 1000 },
    { content: "## Version two\n\nSecond progress version, now closer to the latest answer.", at: 2000 },
    { content: "Latest answer.", at: 3000 },
  ];
  const history = [
    ...Array.from({ length: 14 }, (_, i) => [
      { role: "user", content: `Question ${i} with a little more text`, timestamp: i * 10 + 1 },
      { role: "assistant", content: [{ type: "text", text: `Answer ${i}` }], provider: "test", model: "test", timestamp: i * 10 + 2, stopReason: "stop" },
    ]).flat(),
    { role: "user", content: "Coordinate these tasks", timestamp: 200 },
    { role: "assistant", content: [{ type: "text", text: "Latest answer." }], provider: "test", model: "test", timestamp: 201, stopReason: "stop", editKey: "summary", versions },
  ];
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify(history) });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-message-edited");
  await app.wait(200);
  const region = "id:pip-edit-history-region";
  const edited = "id:pip-message-edited";
  const above = "text:Question 13 with a little more text";
  const closedHeight = () => app.layout(region)?.height ?? 0;
  const waitClosed = () => app.waitUntil(() => closedHeight() <= 0.6, { timeout: 3000 });

  expect(closedHeight()).toBeLessThanOrEqual(0.6);
  await app.hover("text:Latest answer.");
  await app.wait(260);
  expect(closedHeight()).toBeLessThanOrEqual(0.6);
  const editedBefore = app.layout(edited)!;
  const aboveBefore = app.layout(above)!;

  await app.hover(edited);
  await app.waitFor(region);
  await app.wait(320);
  const editedOpen = app.layout(edited)!;
  const aboveOpen = app.layout(above)!;
  const first = app.layout("id:pip-edit-history-version >> nth=0")!;
  const second = app.layout("id:pip-edit-history-version >> nth=1")!;
  const bubble = app.layout("text:Latest answer.")!;
  expect(Math.abs(editedOpen.y - editedBefore.y)).toBeLessThanOrEqual(1);
  expect(aboveOpen.y).toBeLessThan(aboveBefore.y - 30);
  expect(first.y).toBeLessThan(second.y);
  expect(second.y + second.height).toBeLessThanOrEqual(bubble.y + 1);
  expect(app.viewStyle("id:pip-edit-history-version >> nth=0")?.opacity).toBeLessThan(0.6);
  expect(app.viewStyle("id:pip-edit-history-version >> nth=0")?.opacity).toBeGreaterThan(0.4);
  expect(app.viewStyle("text:Latest answer.")?.effectiveOpacity ?? 1).toBe(1);

  await app.hover("text:Latest answer.");
  await app.wait(260);
  expect(app.layout(region)?.height ?? 0).toBeGreaterThan(40);
  await app.hover(region);
  await app.wait(360);
  expect(app.layout(region)?.height ?? 0).toBeGreaterThan(40);
  await app.hover("id:sidebar-pip");
  await waitClosed();
  expect(Math.abs((app.layout(edited)?.y ?? 0) - editedBefore.y)).toBeLessThanOrEqual(0.75);
  expect(Math.abs((app.layout(above)?.y ?? 0) - aboveBefore.y)).toBeLessThanOrEqual(1);

  await app.press(edited);
  await app.waitFor(region);
  await app.wait(320);
  await app.hover("id:sidebar-pip");
  await app.wait(360);
  expect(app.layout(region)?.height ?? 0).toBeGreaterThan(40);
  expect(app.viewStyle("id:pip-edit-history-version >> nth=0")?.effectiveOpacity ?? 0).toBeGreaterThan(0.4);
  await app.press(edited);
  await waitClosed();

});

test("long edited history is bounded, starts at the previous version, and scrolls to the oldest", async () => {
  const versions = Array.from({ length: 9 }, (_, i) => ({
    content: `## Progress version ${i}\n\n${"Earlier details in a bounded version bubble. ".repeat(10)}`,
    at: 1000 + i * 1000,
  }));
  const latest = "All tasks finished.\n\nReady for review.";
  versions[8].content = latest;
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify([
    { role: "user", content: "Coordinate these tasks", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: latest }], provider: "test", model: "test", timestamp: 2, stopReason: "stop", editKey: "summary", versions },
  ]) });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-message-edited");
  expect(app.count("id:pip-sms-bubble")).toBe(2);
  expect(textVisible(app, "Progress version 0")).toBe(false);

  await app.press("id:pip-message-edited");
  await app.waitFor("id:pip-edit-history-region");
  await app.wait(320);
  expect(app.count("id:pip-sms-bubble")).toBe(2);
  expect(app.layout("id:pip-edit-history-region")!.height).toBeLessThanOrEqual(296);
  expect(textVisible(app, "Progress version 7")).toBe(true);
  expect(textVisible(app, "Progress version 0")).toBe(false);
  await app.scroll("id:pip-edit-history", -4000);
  await app.waitUntil(() => textVisible(app, "Progress version 0"), { timeout: 3000 });
  expect(app.count("id:pip-sms-bubble")).toBe(2);
  await app.press("id:pip-message-edited");
  await app.waitUntil(() => (app.layout("id:pip-edit-history-region")?.height ?? 0) <= 0.6, { timeout: 3000 });
});

test("edit history expansion stays keyed to its own row across recycled list cells", async () => {
  const editVersions = (label: string, latest: string) => [
    { content: `## ${label} older\n\n${label} first text.`, at: 1000 },
    { content: latest, at: 2000 },
  ];
  const firstLatest = "First edited latest.";
  const secondLatest = "Second edited latest.";
  const history = [
    { role: "user", content: "first edited question", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: firstLatest }], provider: "test", model: "test", timestamp: 2, stopReason: "stop", editKey: "first", versions: editVersions("First", firstLatest) },
    ...Array.from({ length: 18 }, (_, i) => [
      { role: "user", content: `middle question ${i}`, timestamp: 10 + i * 10 + 1 },
      { role: "assistant", content: [{ type: "text", text: `middle answer ${i}` }], provider: "test", model: "test", timestamp: 10 + i * 10 + 2, stopReason: "stop" },
    ]).flat(),
    { role: "user", content: "second edited question", timestamp: 300 },
    { role: "assistant", content: [{ type: "text", text: secondLatest }], provider: "test", model: "test", timestamp: 301, stopReason: "stop", editKey: "second", versions: editVersions("Second", secondLatest) },
  ];
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify(history) });
  const editedNear = (text: string) => {
    const target = app.layout(`text:${text}`)!;
    let best = 0;
    let distance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < app.count("id:pip-message-edited"); index++) {
      const box = app.layout(`id:pip-message-edited >> nth=${index}`);
      if (!box) continue;
      const d = Math.abs(box.y - target.y);
      if (d < distance) {
        distance = d;
        best = index;
      }
    }
    return `id:pip-message-edited >> nth=${best}`;
  };
  await app.press("id:sidebar-pip");
  await app.waitFor("text:second edited question");
  await app.waitFor("id:pip-message-edited");
  await app.press(editedNear(secondLatest));
  await app.waitFor("text:Second first text.");
  await app.wait(320);

  for (let i = 0; i < 5; i++) await app.scroll("label:Conversation", -1200).catch(() => undefined);
  await app.waitFor("text:first edited question", { timeout: 5000 });
  expect(textVisible(app, "First first text.")).toBe(false);
  await app.press(editedNear(firstLatest));
  await app.waitUntil(() => textVisible(app, "First first text."), { timeout: 3000 });
  expect(textVisible(app, "Second first text.")).toBe(false);

  for (let i = 0; i < 5; i++) await app.scroll("label:Conversation", 1200).catch(() => undefined);
  await app.waitFor("text:second edited question", { timeout: 5000 });
  expect(textVisible(app, "Second first text.")).toBe(true);
  // Regression for P1-2: scrolling back to an already-open edit history on a
  // fresh or recycled list cell must keep it visible (~0.52 effectiveOpacity),
  // never stuck at opacity 0 at full expanded height.
  expect(app.viewStyle("id:pip-edit-history-version >> nth=0")?.effectiveOpacity ?? 0).toBeGreaterThan(0.4);
  await app.press(editedNear(secondLatest));
});

test("Pip restores independent engine/model/thinking preferences and keeps them across /new and engine handoff", async () => {
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      defaultAgentId: "claude",
      personalAgentId: "pi",
      agentSessionChoices: { "persona:pi": { model: { provider: "openai", id: "gpt-5.1" }, thinkingLevel: "high" } },
    }),
  });
  await app.waitFor("text:Default");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "hello Pip");
  await app.submit("label:Message");
  await app.waitFor("label:Send");
  await openRuns(app);
  expect(runValue(app, "model")).toBe("GPT-5.1");
  expect(runValue(app, "thinking")).toBe("High");
  await chooseRun(app, "model", "Claude Sonnet 4.5");
  await chooseRun(app, "thinking", "Low");
  await closeRuns(app);

  // /new starts a fresh conversation that still runs the same way.
  await app.type("label:Message", "/new");
  await app.keyboard.press("escape");
  await app.submit("label:Message");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "still here");
  await app.submit("label:Message");
  await app.waitFor("label:Send");
  await openRuns(app);
  expect(runValue(app, "model")).toBe("Claude Sonnet 4.5");
  expect(runValue(app, "thinking")).toBe("Low");

  await chooseRun(app, "engine", "Claude Code");
  expect(runValue(app, "model")).toBe("Default");
  expect(app.count("id:sidebar-pip")).toBe(1);
  await closeRuns(app);
  await app.wait(500);
  const saved = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(saved.personalAgentId).toBe("claude");
  expect(saved.defaultAgentId).toBe("claude");
  expect(saved.agentSessionChoices["persona:pi"].thinkingLevel).toBe("low");
  expect(saved.agentSessionChoices["persona:pi"].model.id).toBe("claude-sonnet-4-5");

  await chooseRun(app, "engine", "Pi");
  expect(runValue(app, "model")).toBe("Claude Sonnet 4.5");
  expect(runValue(app, "thinking")).toBe("Low");
  expect(app.count("id:sidebar-pip")).toBe(1);
  await closeRuns(app);

  // The same choices come back after a relaunch: read from the identity that keeps them.
  await app.wait(500);
  const cold = await launch({ "pipi.prefs.v1": app.storage()["pipi.prefs.v1"] });
  await cold.waitFor("text:What are we building?");
  await cold.press("id:sidebar-pip");
  await cold.waitFor("text:Hey, I'm Pip.");
  await cold.type("label:Message", "back again");
  await cold.submit("label:Message");
  await cold.waitFor("label:Send");
  await openRuns(cold);
  expect(runValue(cold, "engine")).toBe("Pi");
  expect(runValue(cold, "model")).toBe("Claude Sonnet 4.5");
  expect(runValue(cold, "thinking")).toBe("Low");
});

test("switching Pip's engine during a run preserves the visible conversation and never creates a coding-session Pip", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("id:pip-typing-bubble");
  await chooseRun(app, "engine", "Claude Code");
  expect(runValue(app, "model")).toBe("Default");
  await closeRuns(app);
  await app.waitFor("text:Switched agent from Pi to Claude Code");
  expect(showsInChat(app, "make a plan in steps")).toBe(true);
  expect(app.count("id:sidebar-pip")).toBe(1);
  await app.waitFor("label:Send");
  await app.type("label:Message", "continue Pip");
  await app.submit("label:Message");
  await app.waitFor("id:pip-typing-bubble");
});

const REVEAL_REPLY = "Alpha one.\n\nBeta two.\n\nGamma three.";
const orderOf = (app: App, parts: string[]) => {
  const texts = app.texts();
  return parts.map((part) => texts.indexOf(part));
};

test("a live multi-bubble Pip reply lands whole at once, in order, without a performed reveal", async () => {
  const app = await launch({ "harness.reply": REVEAL_REPLY });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "plain reveal");
  await app.submit("label:Message");

  // The completed message lands as it is: every bubble present in the same commit,
  // in reading order, with no typing bubble performing a backlog and no hidden tail.
  await app.waitFor("text:Alpha one.");
  expect(app.count("id:pip-sms-bubble")).toBe(3);
  expect(showsInChat(app, "Beta two.")).toBe(true);
  expect(showsInChat(app, "Gamma three.")).toBe(true);
  const order = orderOf(app, ["Alpha one.", "Beta two.", "Gamma three."]);
  expect(order[0]).toBeLessThan(order[1]);
  expect(order[1]).toBeLessThan(order[2]);

  // The typing bubble hands off to the landed reply: a short crossfade, never a
  // long coexistence, and no redundant generic status flashing underneath the words.
  let overlapMs = 0;
  let sawWaitingLabel = false;
  for (let elapsed = 0; elapsed < 1100; elapsed += 16) {
    if (app.shows("id:pip-typing-bubble") && app.count("id:pip-sms-bubble") === 3) overlapMs += 16;
    if (app.shows("id:pip-waiting-label")) sawWaitingLabel = true;
    await app.wait(16);
  }
  expect(overlapMs).toBeGreaterThan(0);
  expect(overlapMs).toBeLessThan(180);
  expect(sawWaitingLabel).toBe(false);
  await app.waitFor("label:Copy reply");
  await app.waitUntil(() => !app.shows("id:pip-typing-bubble"));
});

test("a settled Pip tail rests on the compact bottom gap while the working footer folds away", async () => {
  const history = Array.from({ length: 20 }, (_, i) => [
    { role: "user", content: `bottom question ${i}`, timestamp: i * 10 + 1 },
    { role: "assistant", content: [{ type: "text", text: `bottom answer ${i}` }], provider: "test", model: "test", timestamp: i * 10 + 2, stopReason: "stop" },
  ]).flat();
  const app = await launch({
    "harness.scenario": "history",
    "harness.history": JSON.stringify(history),
    "harness.pace": "150",
    "harness.reply": "Bottom probe answer.",
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:bottom answer 19");
  await app.wait(500);

  const count = app.count("id:pip-sms-bubble");
  const bubble = app.layout(`id:pip-sms-bubble >> nth=${count - 1}`)!;
  const composer = app.layout("id:composer-docked")!;
  const visibleGap = composer.y + 12 - (bubble.y + bubble.height);
  console.log(`[pip bottom gap] visible=${visibleGap.toFixed(2)}pt bubbleBottom=${(bubble.y + bubble.height).toFixed(2)} composerTop=${(composer.y + 12).toFixed(2)}`);
  expect(visibleGap).toBeGreaterThanOrEqual(14);
  expect(visibleGap).toBeLessThanOrEqual(16.5);
  expect(app.layout("id:pip-working-footer")?.height ?? 0).toBeLessThanOrEqual(0.5);

  await app.type("label:Message", "bottom probe");
  await app.submit("label:Message");
  await app.waitFor("id:pip-working-row", { timeout: 10_000 });
  await app.waitUntil(() => (app.layout("id:pip-working-footer")?.height ?? 0) === 36, { timeout: 3000 });
  await app.waitFor("text:Bottom probe answer.");
  await app.waitUntil(() => !app.shows("id:pip-typing-bubble"));
  await app.waitUntil(() => (app.layout("id:pip-working-footer")?.height ?? 0) <= 0.5, { timeout: 5000 });
});

test("a steering message lands after the reply it did not shape, in causal reading order", async () => {
  const app = await launch({ "harness.reply": REVEAL_REPLY });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "plain cross reveal");
  await app.submit("label:Message");
  await app.waitFor("text:wait, one more thing");
  expect(showsInChat(app, "wait, one more thing")).toBe(true);

  // The reply answers the first message only: it lands whole, ahead of the steering note
  // that will shape the next turn. No rearrangement, no persisted crossing anchors.
  await app.waitFor("text:Alpha one.");
  expect(app.count("id:pip-sms-bubble")).toBe(3);
  const order = orderOf(app, ["plain cross reveal", "Alpha one.", "Beta two.", "Gamma three.", "wait, one more thing"]);
  expect(order[0]).toBeLessThan(order[1]);
  expect(order[1]).toBeLessThan(order[2]);
  expect(order[2]).toBeLessThan(order[3]);
  expect(order[3]).toBeLessThan(order[4]);
  expect(app.storage()["pipi.interleaves.v1"]).toBeUndefined();
});

test("history and Reduced Motion render every Pip bubble at once in order", async () => {
  const history = await launch({
    "harness.scenario": "history",
    "harness.history": JSON.stringify([
      { role: "user", content: "plain reveal", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: REVEAL_REPLY }], provider: "test", model: "test", timestamp: 2, stopReason: "stop" },
    ]),
  });
  await history.press("id:sidebar-pip");
  await history.waitFor("text:Alpha one.");
  expect(history.count("id:pip-sms-bubble")).toBe(3);
  expect(history.shows("id:pip-typing-bubble")).toBe(false);

  const reduced = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
    storage: { "harness.scenario": "stream", "harness.reply": REVEAL_REPLY },
  });
  await reduced.press("id:sidebar-pip");
  await reduced.waitFor("text:Hey, I'm Pip.");
  await reduced.type("label:Message", "plain reveal");
  await reduced.submit("label:Message");
  await reduced.waitFor("text:Alpha one.");
  expect(reduced.count("id:pip-sms-bubble")).toBe(3);
  await reduced.wait(500);
  expect(reduced.shows("id:pip-typing-bubble")).toBe(false);
});

test("leaving Pip and returning shows every bubble statically", async () => {
  const app = await launch({ "harness.reply": REVEAL_REPLY });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "plain reveal");
  await app.submit("label:Message");
  await app.waitFor("text:Alpha one.");
  expect(app.count("id:pip-sms-bubble")).toBe(3);

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("label:Conversation");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Alpha one.");
  expect(app.count("id:pip-sms-bubble")).toBe(3);
  expect(showsInChat(app, "Beta two.")).toBe(true);
  expect(showsInChat(app, "Gamma three.")).toBe(true);
  expect(app.shows("id:pip-typing-bubble")).toBe(false);
});

test("a pre-echo wake burst ends in one sent bubble — the echo confirms it in place, never twins it", async () => {
  const app = await launch();
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  // "wake" makes the scripted run breathe a Devin-style wake turn first: its
  // second assistant message carries no `turnStart`, so it lands between the
  // staged bubble and its echo — the ordering that used to commit the bubble
  // early and mint a twin on echo (the two-stage entrance).
  await app.type("label:Message", "wake the bear");
  await app.submit("label:Message");
  await app.waitFor("text:wake the bear");

  // Through the whole burst and echo: one outgoing bubble, mounted once.
  let appeared = false,
    dipped = false,
    maxBubbles = 0;
  for (let elapsed = 0; elapsed < 6_000; elapsed += 16) {
    const n = app.count("id:message-bubble");
    if (n > 0) appeared = true;
    if (appeared && n === 0) dipped = true;
    if (n > maxBubbles) maxBubbles = n;
    await app.wait(16);
  }
  expect(appeared).toBe(true);
  expect(dipped).toBe(false);
  expect(maxBubbles).toBe(1);

  await app.waitUntil(() => showsInChat(app, "Background check done."), { timeout: 10_000 });
  await app.waitUntil(() => app.shows("label:Send"), { timeout: 15_000 });
  await app.wait(300);
  expect(app.count("id:message-bubble")).toBe(1);
  expect(app.count("label:Conversation >> text:wake the bear")).toBe(1);
});

