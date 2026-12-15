import { afterAll, expect, open, test } from "nsh/test";
import type { OpenOptions } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";
import { resolve } from "path";
import { pathToFileURL } from "url";

afterAll(removeTempDirs);

/** Opens the app on the scripted Pi (Harness.tsx) as a desktop window. */
const launch = (scenario = "welcome", options: OpenOptions = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario }, ...options });

test("greets with Pip and lists the folder's sessions", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("label:pipi")).toBeGreaterThan(0);
  expect(app.texts()).toContain("Refactor the transcript reducer");
  expect(app.texts()).not.toContain("Today");
  expect(app.texts()).toContain("Sonnet 4.5");
});

test("streams a run: thinking, a tool call, then the reply", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan");
  await app.waitFor("text:Steps");
  // Once the answer is known, the turn's process folds under its header.
  await app.waitFor("text:Send", { timeout: 200 }).catch(() => undefined);
  await app.waitFor("label:Send");
  expect(app.count("label:Stop")).toBe(0);
  expect(app.texts()).not.toContain("package.json");
  // The header unfolds its grouped process; unfolding the group shows the reasoning and the tool call in order.
  await app.press("text:Finished in under 1 second");
  await app.waitFor("text:Read package.json");
  expect(app.texts()).not.toContain("View reasoning");
  await app.press("text:Read package.json");
  await app.waitFor("text:View reasoning");
  await app.waitFor("text:package.json");
});

test("a turn's process unfolds to its prose and grouped tool calls, and a call to its output", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");
  expect(app.texts()).not.toContain("ls -la");
  expect(app.texts()).not.toContain("App.tsx\nnsh.json\npackage.json");
  // The turn's header unfolds its process: what it wrote on the way, and its calls as one row.
  await app.press("text:Finished in under 1 second");
  await app.waitFor("text:Let me take a look around.");
  // The row of calls unfolds to each call, and a call to its output.
  await app.press("text:Ran ls, Read package.json");
  await app.waitFor("text:ls -la");
  await app.press("text:ls -la");
  await app.waitFor("text:App.tsx\nnsh.json\npackage.json");
});

test("pastes a screenshot and copied files as attachments, not paths", async () => {
  const imagePath = resolve("icon.png");
  const textPath = resolve("AGENTS.md");
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // A screenshot paste brings its bytes: a thumbnail in the tray, nothing in the text.
  await app.paste("label:Message", { files: ["icon.png"] });
  await app.waitFor("label:Remove image");
  expect(app.value("label:Message") ?? "").toBe("");

  // An image copied in a file manager arrives as a file: URL — it attaches too,
  // rather than turning into a path in the input.
  await app.press("label:Remove image");
  await app.paste("label:Message", { uris: [pathToFileURL(imagePath).href], text: imagePath });
  await app.waitFor("label:icon.png");
  expect(app.value("label:Message") ?? "").toBe("");

  // A copied non-image file goes in as its path: a reference the agent reads with tools.
  await app.paste("label:Message", { uris: [pathToFileURL(textPath).href], text: pathToFileURL(textPath).href });
  await app.waitUntil(() => app.value("label:Message") === textPath);

  // Plain text still pastes as text.
  await app.clear("label:Message");
  await app.paste("label:Message", { text: "two\nlines" });
  await app.waitUntil(() => app.value("label:Message") === "two\nlines");
});

test("switches sessions and starts a new one", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
});

test("a chat runs in the app's own special workspace under Workspaces, never persisted as a project", async () => {
  const dir = tempDir("pipi-chat");
  const app = await launch("welcome", { storage: { "harness.scenario": "welcome", "harness.dataDir": dir } });
  await app.waitFor("text:What are we building?");
  // Sidebar top keeps only New session; Chat lives as a special workspace inside Workspaces.
  expect(app.count("id:sidebar-new-chat")).toBe(0);
  await app.press("id:sidebar-workspaces >> id:sidebar-chat-workspace");
  await app.waitFor("text:What's on your mind?");
  expect(app.texts()).toContain("Pi · Chat");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:Here is the plan.");
  await app.waitFor("id:sidebar-recents >> text:make a plan");
  expect(app.count("id:sidebar-workspaces >> text:make a plan")).toBe(1);
  const prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.workspaces ?? []).not.toContain(`${dir}/chat`);
  expect(prefs.activeWorkspace).not.toBe(`${dir}/chat`);

  // Another chat from the special workspace's `+` stays a chat; New session goes back to the project.
  await app.hover("id:sidebar-workspaces >> id:sidebar-chat-workspace");
  await app.press("id:sidebar-workspaces >> id:sidebar-chat-new");
  await app.waitFor("text:What's on your mind?");
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  expect(app.texts()).toContain("Pi · ~");
  expect(app.count("id:sidebar-recents >> text:make a plan")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:make a plan")).toBe(1);
});

test("a blank tab comes back in the folder it was left in", async () => {
  const app = await launch("welcome", { storage: { "harness.scenario": "welcome", "harness.dataDir": tempDir("pipi-chat-tab") } });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-workspaces >> id:sidebar-chat-workspace");
  await app.waitFor("text:What's on your mind?");
  const toggleTab = () => app.keyboard.press("mod+shift+]");
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await toggleTab();
  await app.waitFor("text:What's on your mind?");
  await toggleTab();
  await app.waitFor("text:What are we building?");
  await toggleTab();
  await app.waitFor("text:What's on your mind?");

  // Moved from the chat to a project in the folder picker, the tab stays in the project.
  await app.press("text:Pi · Chat");
  await app.press("text:pip >> nth=1");
  await app.waitFor("text:What are we building?");
  await toggleTab();
  await toggleTab();
  await app.waitFor("text:What are we building?");
  expect(app.texts()).toContain("Pi · ~");
});

test("the blank tab a closed chat leaves stays a chat", async () => {
  const app = await launch("welcome", { storage: { "harness.scenario": "welcome", "harness.dataDir": tempDir("pipi-chat-close") } });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-workspaces >> id:sidebar-chat-workspace");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:Here is the plan.");
  await app.rightClick("id:session-pill");
  await app.chooseMenuItem("Close Tab");
  await app.waitFor("text:What's on your mind?");

  await app.rightClick("id:sidebar-recents >> text:make a plan");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("text:Here is the plan.");
  await app.keyboard.press("mod+shift+[");
  await app.waitFor("text:What's on your mind?");
});

test("without a provider, leads to the agent's providers and connects one", async () => {
  const app = await launch("connect");
  await app.waitFor("text:Connect a model to begin");
  await app.press("text:Configure Pi");
  await app.waitFor("text:Anthropic");
  await app.press("text:Add Key >> nth=0");
  await app.type("label:Anthropic API key", "sk-ant-test");
  await app.press("text:Save");
  await app.waitFor("text:Key saved. The provider's models are ready.");
  expect(app.texts().some((text) => text.startsWith("API key · "))).toBe(true);
});

test("Usage shows what each agent reported: a cost only where one was named, no zeros for an agent that reported nothing", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-usage");
  await app.waitFor("text:By agent");
  await app.press("id:usage-metric-tokens");
  await app.waitFor("text:No usage reported: Kimi Code (2 sessions)");
  const texts = app.texts();
  // Pi and Claude Code named a cost; Codex reported tokens and none.
  expect(texts.some((text) => text.endsWith(" · $4.31"))).toBe(true);
  expect(texts.some((text) => text.endsWith(" · $3.11"))).toBe(true);
  expect(texts.some((text) => text.includes("$0.00"))).toBe(false);
  expect(texts).toContain("31");
  expect(texts).toContain("760 msgs · 1.9k tools");
  // Kimi reported nothing: named once below the list, with no row of its own.
  expect(texts.filter((text) => text.includes("Kimi"))).toEqual(["No usage reported: Kimi Code (2 sessions)"]);
});

test("Settings keeps the same sections whichever agent is active; Pi's providers sit under Agents", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  const sections = ["general", "agents", "archive", "usage", "about"];
  const shown = () => sections.map((id) => app.count(`id:settings-nav-${id}`));

  // On Pi: no section of its own; its providers open from its row and lead back to the list.
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");
  expect(shown()).toEqual([1, 1, 1, 1, 1]);
  expect(app.count("id:settings-nav-providers")).toBe(0);
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.press("text:Providers");
  await app.waitFor("text:Anthropic");
  expect(app.texts()).toContain("Steering messages");
  await app.press("id:settings-back");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);

  // On another agent: the same sections, and Pi's keys still there to manage.
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-engine-claude");
  await app.waitFor("id:composer-run-apply");
  await app.press("id:composer-run-apply");
  await app.waitFor("text:Default");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");
  expect(shown()).toEqual([1, 1, 1, 1, 1]);
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.press("text:Providers");
  await app.waitFor("text:Anthropic");
  // The run knobs belong to a running Pi session: here they give way to the switch.
  expect(app.texts()).not.toContain("Steering messages");
  expect(app.texts()).toContain("Switch to Pi");
});

test("changes the model from the composer", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-model-gpt-5.1");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
  expect(app.texts()).toContain("GPT-5.1");
  expect(app.texts()).not.toContain("Sonnet 4.5");
});

test("remembers the chosen model and thinking depth for the next session", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  // Pick a different model and a deeper thinking level inside the unified engine panel.
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-model-gpt-5.1");
  await app.waitFor("id:composer-run-thinking-high");
  await app.press("id:composer-run-thinking-high");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi · GPT-5.1 · High");
  // A fresh session opens on the engine's own default; pipi puts the picks back.
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.texts().includes("GPT-5.1"));
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi · GPT-5.1 · High");
  expect(app.texts()).not.toContain("Sonnet 4.5");
});

test("restores the last picks on the fresh session of a relaunch", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        agentSessionChoices: { pi: { model: { provider: "openai", id: "gpt-5.1" }, thinkingLevel: "high" } },
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.texts().includes("GPT-5.1"));
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi · GPT-5.1 · High");
  expect(app.texts()).not.toContain("Sonnet 4.5");
});

test("says so when Pi cannot start, and offers a restart", async () => {
  const app = await launch("failed");
  await app.waitFor("text:Pi could not start");
  await app.press("text:View technical details");
  await app.waitUntil(() => app.texts().includes("spawn node ENOENT"));
  expect(app.texts()).toContain("Restart Pi");
});

test("cold boot auto-heals from uninstalled pi onto a ready installed agent without showing a failure screen", async () => {
  const app = await launch("welcome", {
    storage: {
      "harness.scenario": "welcome",
      "harness.agents": JSON.stringify(["claude", "codex", "hermes"]),
      "harness.startDelay": "80",
      "harness.probeDelay": "20",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.texts().includes("Codex · ~"));
  expect(app.texts()).not.toContain("Pi could not start");
  expect(app.texts()).not.toContain("Pi CLI isn't installed");
  const prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.defaultAgentId).toBe("codex");
});

test("missing Pi CLI decouples pipi from Pi and never shows a hardcoded Pi-not-running placeholder", async () => {
  const enApp = await launch("failed", {
    storage: {
      "harness.scenario": "failed",
      "harness.agents": JSON.stringify([]),
    },
  });
  await enApp.waitFor("text:Pi CLI isn't installed");
  expect(enApp.texts()).toContain("pipi doesn't require Pi — you can run any coding agent installed on this device.");
  expect(enApp.texts()).toContain("Configure Agents…");
  expect(enApp.texts()).toContain("Retry Pi");
  expect(enApp.texts()).not.toContain("Pi is not running");
  // Both the Failure heading and the Composer placeholder read "Pi CLI isn't installed".
  expect(enApp.texts().filter((t) => t === "Pi CLI isn't installed").length).toBeGreaterThanOrEqual(2);

  const zhApp = await launch("failed", {
    locale: "zh-Hans-CN",
    storage: {
      "harness.scenario": "failed",
      "harness.agents": JSON.stringify([]),
    },
  });
  await zhApp.waitFor("text:Pi CLI 未安装");
  expect(zhApp.texts()).toContain("pipi 不依赖 Pi——你可以直接使用本机已安装的任意编码智能体。");
  expect(zhApp.texts()).toContain("配置智能体…");
  expect(zhApp.texts()).toContain("重试 Pi");
  expect(zhApp.texts()).not.toContain("Pi 未运行");
});

test("failure card offers one-click switch to installed agents and switches engine when primary CTA is pressed", async () => {
  // Boot onto Claude Code (start #1 succeeds), then open a saved Pi session in another workspace so Pi fails while uninstalled.
  const now = Date.now();
  const app = await launch("welcome", {
    locale: "zh-Hans-CN",
    storage: {
      "harness.scenario": "welcome",
      "harness.agents": JSON.stringify(["claude", "codex", "hermes"]),
      "harness.sessions": JSON.stringify([
        { path: "/sessions/legacy-pi.jsonl", id: "1", firstMessage: "Old Pi session", messageCount: 5, created: now - 60_000, modified: now - 60_000, agentId: "pi" },
      ]),
      "harness.starts": "1",
      "harness.then": "120:/sessions/legacy-pi.jsonl@/Users/pip/code/other",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, defaultAgentId: "claude" }),
    },
  });
  await app.waitFor("text:Pi CLI 未安装");
  expect(app.texts()).toContain("pipi 不依赖 Pi——你可以直接使用本机已安装的任意编码智能体。");
  // Codex is signed in (tier 0), so it takes the primary CTA while Claude Code & Hermes appear as quick-switch capsules.
  expect(app.texts()).toContain("改用 Codex 启动");
  expect(app.texts()).toContain("或切换到");
  expect(app.count("id:failure-switch-primary")).toBe(1);
  expect(app.count("id:failure-switch-claude")).toBe(1);
  expect(app.count("id:failure-switch-hermes")).toBe(1);
  expect(app.texts()).toContain("重试 Pi");
  expect(app.texts()).not.toContain("Pi 未运行");

  // Pressing the primary CTA switches the active engine away from Pi onto Codex and updates defaultAgentId.
  await app.press("id:failure-switch-primary");
  await app.waitFor("text:Codex 无法启动");
  // Composer placeholder reflects the actual active agent (Codex), never hardcoded "Pi 未运行".
  expect(app.texts()).toContain("Codex 未运行");
  expect(app.texts()).not.toContain("Pi 未运行");
  const prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.defaultAgentId).toBe("codex");
});

test("follows a Chinese system locale and switches language live in Settings", async () => {
  const zhApp = await launch("welcome", { locale: "zh-Hans-CN" });
  await zhApp.waitFor("text:今天要构建什么？");
  expect(zhApp.texts()).toContain("工作区");
  expect(zhApp.count("label:设置")).toBeGreaterThan(0);

  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("text:General >> nth=0");
  await app.waitFor("text:Language");
  expect(app.texts()).toContain("Wallpaper");
  expect(app.texts()).toContain("Wallpaper folder");
  await app.press("id:settings-language-trigger");
  await app.waitFor("id:settings-language-menu");
  await app.press("id:settings-language-zh");
  await app.waitFor("text:语言");
  expect(app.texts()).toContain("主题");
  expect(app.texts()).toContain("壁纸");
  expect(app.texts()).toContain("壁纸文件夹");
  expect(app.texts()).toContain("智能体");
  await app.press("id:settings-language-trigger");
  await app.press("id:settings-language-de");
  await app.waitFor("text:Sprache");
  expect(app.texts()).toContain("Design");
  await app.press("id:settings-language-trigger");
  await app.press("id:settings-language-zh");
  await app.waitFor("text:语言");
  await app.keyboard.press("escape");
  await app.waitFor("text:今天要构建什么？");
});

test("organizes multiple projects in the sidebar and opens sessions across workspaces", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  // All three project workspaces appear in the sidebar tree with their sessions
  expect(app.texts()).toContain("pipi");
  expect(app.texts()).toContain("nsh");
  expect(app.texts()).toContain("pi-docs");
  expect(app.texts()).toContain("Fix QuickJS GC mark phase");

  // Clicking a session under another project switches workspaces and loads that session
  await app.press("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase");
  await app.waitFor("text:Here is the plan.");
  expect(app.texts()).toContain("Fix QuickJS GC mark phase");

  // Collapsing a project hides its sessions in the workspace group (最近 keeps its own
  // copy of recent sessions) while keeping siblings intact and the row quiet
  await app.press("label:Collapse pipi");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer") === 0);
  expect(app.shows("label:Expand pipi")).toBe(true);
  expect(app.texts()).toContain("Benchmark native list recycling");

  // Collapsing and re-expanding a subsequent project folder also updates cleanly
  await app.press("label:Collapse nsh");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Benchmark native list recycling") === 0);
  expect(app.shows("label:Expand nsh")).toBe(true);
  await app.press("label:Expand nsh");
  await app.waitFor("text:Benchmark native list recycling");

  await app.press("label:Expand pipi");
  await app.waitFor("text:Refactor the transcript reducer");

  // Starting a new session directly inside another workspace switches to it cleanly
  await app.hover("label:New session in pi-docs");
  await app.press("label:New session in pi-docs");
  await app.waitFor("text:Pi · ~/code/pi-docs");

  // Adding a new project folder adds it to the sidebar tree and opens it
  await app.hover("label:Add project folder");
  await app.press("label:Add project folder");
  await app.waitFor("text:Pi · ~/code/new-app");
  expect(app.texts()).toContain("new-app");

  // The 工作区 group folds as a unit while 最近 stays open underneath it
  await app.press("label:Collapse Workspaces");
  await app.waitUntil(() => !app.texts().includes("pi-docs"));
  expect(app.texts()).toContain("Recent");
  expect(app.texts()).toContain("Fix QuickJS GC mark phase");
  await app.press("label:Expand Workspaces");
  await app.waitFor("text:pi-docs");
});

test("renames from the title bar: a press outside commits, Escape cancels", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");

  // Open the inline rename from the session pill's menu and type a new name.
  await app.rightClick("id:session-pill");
  await app.chooseMenuItem("Rename…");
  await app.waitFor("label:Session name");
  await app.clear("label:Session name");
  await app.type("label:Session name", "Renamed session");

  // A press outside the field commits it.
  await app.press("label:Collapse Workspaces");
  await app.waitUntil(() => app.texts().includes("Renamed session"));
  expect(app.count("label:Session name")).toBe(0);

  // Escape drops the edit instead.
  await app.rightClick("id:session-pill");
  await app.chooseMenuItem("Rename…");
  await app.waitFor("label:Session name");
  await app.clear("label:Session name");
  await app.type("label:Session name", "Discarded name");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Session name"));
  expect(app.texts()).not.toContain("Discarded name");
  expect(app.texts()).toContain("Renamed session");
});

test("hides and shows the sidebar with its session list intact", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.texts()).toContain("Refactor the transcript reducer");

  // mod+b and the corner button fold the sidebar away; the title bar offers it back.
  await app.press("label:Hide sidebar");
  await app.waitUntil(() => !app.texts().includes("Refactor the transcript reducer"));
  expect(app.count("label:Show sidebar")).toBeGreaterThan(0);

  await app.press("label:Show sidebar");
  await app.waitFor("text:Refactor the transcript reducer");
});

test("switches external coding agent mid-session with portable context handoff", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");

  // Switch active agent harness in the composer from Pi -> Claude Code via unified PersonaRunPanel.
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-engine-claude");
  await app.waitFor("id:composer-run-apply");
  await app.press("id:composer-run-apply");

  // Portable Context Handoff divider appears while preserving prior transcript rows, and Claude Code's models load
  await app.waitFor("text:Switched agent from Pi to Claude Code");
  expect(app.texts()).toContain("Default");
  expect(app.texts()).toContain("Here is the plan.");
});

test("runs parallel compare sessions in isolated worktrees and opens one from the sidebar", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  // Open the compare sheet with its shortcut
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Compare Agents");
  await app.type("label:Comparison task", "Audit security and add rate limiting");
  await app.press("text:Launch Comparison");

  // Compare sessions nest under the current one in the sidebar — each its own agent's run
  await app.waitFor("text:Pi · Audit security and add rate limiting", { timeout: 30_000 });
  await app.waitFor("text:Claude Code · Audit security and add rate limiting");
  expect(app.texts()).toContain("Codex · Audit security and add rate limiting");

  // Finishing marks each row unread — the answers are the user's, not the parent's
  await app.waitUntil(() => app.count("id:sidebar-child-unread") >= 3 || app.count("id:sidebar-child-running") + app.count("id:sidebar-child-unread") >= 3, { timeout: 60_000 });
  await app.waitUntil(() => app.count("id:sidebar-child-unread") >= 3, { timeout: 60_000 });
});

test("configures external coding agents and adds a custom ACP agent in Settings", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Agents >> nth=0");
  await app.press("text:Agents >> nth=0");
  await app.waitFor("text:Coding Agent Harnesses");
  expect(app.texts()).toContain("Claude Code");
  expect(app.texts()).toContain("Codex");
  await app.press("id:agents-show-supported");
  await app.waitUntil(() => app.texts().includes("Devin"));

  await app.press("text:Add ACP Agent");
  await app.type("label:Agent name", "Custom ACP");
  await app.type("label:Executable command", "custom-acp");
  await app.type("label:Command arguments", "acp");
  await app.press("text:Save ACP Agent");
  await app.waitFor("text:Added custom agent \"Custom ACP\".");
  expect(app.texts()).toContain("Custom ACP");
});

test("the agents search hint is app-rendered text that clears on typing", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Agents >> nth=0");
  await app.press("text:Agents >> nth=0");
  await app.waitFor("text:Coding Agent Harnesses");

  // The hint sits in an overlay, not the host input, so it rides the page's
  // entrance as composited texture instead of re-rasterizing host text.
  expect(app.texts()).toContain("Filter engines (Devin, Gemini, Grok…)");
  await app.type("label:Search coding agents", "claude");
  expect(app.texts()).not.toContain("Filter engines (Devin, Gemini, Grok…)");
  expect(app.texts()).toContain("Claude Code");
  expect(app.texts()).not.toContain("Codex");
});

test("shows tool permission confirmation inline above the composer while keeping chat history visible", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");

  await app.type("label:Message", "run with confirm");
  await app.submit("label:Message");

  // Inline confirmation bar appears above the composer with formatted command (not raw JSON)
  await app.waitFor("text:Allow shell command?");
  const texts = app.texts();
  expect(texts).toContain("Here is the plan.");
  expect(texts).toContain('ls -la thirdparty/ 2>/dev/null && echo "---"');
  expect(texts.some((t) => t.includes('"command":'))).toBe(false);

  // Approving inline resumes execution and completes the reply
  await app.press("text:Allow");
  await app.waitFor("label:Send");

  // Declining inline stops the tool cleanly without hiding the conversation
  await app.type("label:Message", "try another confirm");
  await app.submit("label:Message");
  await app.waitFor("text:Allow shell command?");
  await app.press("text:Deny");
  await app.waitFor("text:Understood, skipped the shell command.");
  expect(app.texts()).toContain("Here is the plan.");
});

test("answers an Antigravity form in place, stepping cleanly while preserving the chat draft", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:question-form");
  await app.waitFor("text:Which fruit should we use for the recipe?");
  // A normal coding session takes over the bottom dock cleanly in place without stacking the three-island bar underneath.
  expect(app.count("id:composer-docked >> id:question-form")).toBe(1);
  expect(app.count("id:composer-question-card")).toBe(1);
  expect(app.count("id:composer-message-bar")).toBe(0);
  expect(app.count("label:Conversation >> id:question-form")).toBe(0);
  expect(app.count("id:persona-question-bubble")).toBe(0);
  const questionCard = app.layout("id:composer-question-card")!;
  expect(questionCard.width).toBeLessThanOrEqual(680.5);
  // Boilerplate count-only message is suppressed and step 2 stays hidden until step 1 advances.
  expect(app.texts()).not.toContain("The agent has 2 questions.");
  expect(app.texts()).not.toContain("Which toppings do you want?");

  // Stepping out to queue a separate draft preserves it intact when returning to answer.
  await app.press("id:question-to-draft");
  await app.waitFor("label:Message");
  await app.waitFor("id:composer-form-resume");
  await app.type("label:Message", "a separate chat draft");
  await app.waitFor("label:Queue");
  await app.press("id:question-resume");
  await app.waitFor("id:question-form");
  expect(app.count("id:composer-message-bar")).toBe(0);

  // "Other…" stays folded until chosen, then expands inline and submits into step 2.
  await app.press("text:Other…");
  await app.type("label:Custom answer for Which fruit should we use for the recipe?", "Mango");
  await app.press("id:question-next");
  await app.waitFor("text:Which toppings do you want?");
  await app.press("text:Honey");
  await app.press("text:Yogurt");

  // Submitting records the answers as a user bubble and restores the untouched draft.
  await app.press("id:question-submit");
  await app.waitFor('text:Answers received: {"q1_other":"Mango","q2":["1","2"]}');
  const texts = app.texts();
  expect(texts).toContain("Which fruit should we use for the recipe?: Mango\nWhich toppings do you want?: Honey, Yogurt");
  await app.waitUntil(() => !app.shows("id:question-form"));
  expect(app.value("label:Message")).toBe("a separate chat draft");
});

test("a blocked question reappears on its own session and can be skipped there", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:question-form");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  expect(app.shows("id:question-form")).toBe(false);
  await app.press("id:sidebar-workspaces >> text:ask a question");
  await app.waitFor("id:question-form");
  await app.press("id:question-skip");
  await app.waitFor("text:Question declined.");
});

test("shows what is sent during a run in the conversation alone, and takes each message back from its own bubble", async () => {
  const app = await launch("slow", { clock: {} });
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor("text:Part 1 of the plan", { timeout: 30000 });

  await app.type("label:Message", "also update the readme");
  await app.keyboard.press("mod+enter");
  await app.type("label:Message", "keep the changelog in step");
  await app.submit("label:Message");
  await app.type("label:Message", "then tag the release");
  await app.keyboard.press("mod+enter");
  await app.waitFor("label:Conversation >> text:then tag the release");
  // The bubbles show in the order sent, each once: nothing lists them a second time over the composer.
  const texts = app.texts();
  expect(texts.indexOf("also update the readme")).toBeLessThan(texts.indexOf("keep the changelog in step"));
  expect(texts.indexOf("keep the changelog in step")).toBeLessThan(texts.indexOf("then tag the release"));
  for (const text of ["also update the readme", "keep the changelog in step", "then tag the release"]) {
    expect(texts.filter((item) => item === text).length).toBe(1);
  }
  expect(app.count("label:Queued messages")).toBe(0);
  expect(app.value("label:Message")).toBe("");
  // Every waiting bubble carries its own controls.
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 3);
  expect(app.count("label:Edit queued message")).toBe(3);
  expect(app.count("label:Remove from queue")).toBe(3);

  // Edit the second one: it alone comes back as a draft, the others keep waiting.
  await app.press("label:Edit queued message >> nth=1");
  await app.waitUntil(() => app.value("label:Message") === "keep the changelog in step");
  await app.waitUntil(() => app.count("label:Conversation >> text:keep the changelog in step") === 0);
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2);
  expect(app.count("label:Conversation >> text:also update the readme")).toBe(1);
  expect(app.count("label:Conversation >> text:then tag the release")).toBe(1);

  // Remove the first: gone from the queue, and not into the composer.
  await app.press("label:Remove from queue >> nth=0");
  await app.waitUntil(() => app.count("label:Conversation >> text:also update the readme") === 0);
  expect(app.value("label:Message")).toBe("keep the changelog in step");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 1);
  expect(app.texts().some((text) => /^Part \d+ of the plan$/.test(text))).toBe(true);

  // Send the edited steering message again: it waits behind the earlier follow-up on screen.
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2);
  const waitingTexts = app.texts();
  expect(waitingTexts.indexOf("then tag the release")).toBeLessThan(waitingTexts.indexOf("keep the changelog in step"));

  // Advance the run through delivery: steering is answered before the follow-up, not in send order.
  await app.waitFor("label:Send", { timeout: 120000 });
  expect(app.count("label:Conversation >> text:then tag the release")).toBe(1);
  expect(app.count("label:Conversation >> text:also update the readme")).toBe(0);
  expect(app.count("label:Conversation >> text:keep the changelog in step")).toBe(1);
  expect(app.count("label:Conversation >> label:Edit queued message")).toBe(0);
  const deliveredTexts = app.texts();
  expect(deliveredTexts.indexOf("keep the changelog in step")).toBeLessThan(deliveredTexts.indexOf("then tag the release"));
}, 600000);

test("keeps a run going in the background when switching sessions, and resumes it", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan");

  // Leave while the reply is still streaming: the sidebar marks the session as running off screen.
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.waitUntil(() => app.shows("label:Running in the background"));

  // Coming back mid-run adopts the same process: it is still working, and finishes here.
  await app.press("id:sidebar-workspaces >> text:make a plan");
  await app.waitFor("label:Stop", { timeout: 10000 });
  await app.waitFor("text:Steps", { timeout: 20000 });
  await app.waitFor("label:Send", { timeout: 20000 });

  // A run left alone finishes off screen and reports back without taking the screen.
  await app.type("label:Message", "one more plan");
  await app.submit("label:Message");
  await app.waitFor("text:one more plan");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.waitFor("text:make a plan finished in the background.", { timeout: 30000 });
  await app.waitUntil(() => !app.texts().some((text) => text.includes("finished in the background")));

  // Its reply is waiting, and the agent keeps answering without restarting.
  await app.press("id:sidebar-workspaces >> text:make a plan");
  await app.waitFor("text:one more plan");
  await app.waitFor("label:Send", { timeout: 10000 });
  expect(app.texts()).toContain("Steps");
}, 90000);

test("switches projects while a run works, and comes back to it", async () => {
  const app = await launch("multi-slow");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan");

  // Open a session in another project while the run is going: its process keeps working.
  await app.press("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase");
  await app.waitFor("text:Here is the plan.");
  await app.waitUntil(() => app.shows("label:Running in the background"));

  // The parked run finishes in its own project, and the sidebar still lists it there.
  await app.waitFor("text:make a plan finished in the background.", { timeout: 30000 });
  expect(app.texts()).toContain("pipi");
  await app.waitUntil(() => !app.texts().some((text) => text.includes("finished in the background")));

  // Coming back switches the project and adopts the session with its reply.
  await app.press("id:sidebar-workspaces >> text:make a plan");
  await app.waitFor("text:Steps");
  expect(app.texts()).toContain("make a plan");
  expect(app.shows("label:Running in the background")).toBe(false);
}, 60000);

test("preserves queued steering and follow-up messages across session switches and delivers them in the background", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan");

  // Queue both a follow-up and a steering message while the first turn is still running.
  await app.type("label:Message", "also update the readme");
  await app.keyboard.press("mod+enter");
  await app.type("label:Message", "keep the changelog in step");
  await app.submit("label:Message");
  await app.waitFor("text:keep the changelog in step");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2);

  // Switch to another session while Turn 1 is still streaming and 2 messages are queued.
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  expect(app.count("label:Conversation >> label:Edit queued message")).toBe(0);

  // Switch back mid-run: the daemon replays `queue_update`, and the waiting bubbles stand in the conversation again.
  await app.press("id:sidebar-workspaces >> text:make a plan");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2, { timeout: 10000 });
  const midTexts = app.texts();
  expect(midTexts).toContain("keep the changelog in step");
  expect(midTexts).toContain("also update the readme");
  // Bubbles in the order sent, each once.
  expect(midTexts.indexOf("also update the readme")).toBeLessThan(midTexts.indexOf("keep the changelog in step"));
  expect(midTexts.filter((text) => text === "also update the readme").length).toBe(1);

  // Switch away again and let the session drain all queued messages in the background.
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.waitFor("text:make a plan finished in the background.", { timeout: 60000 });

  // Reopen the session: Turn 1 and both queued messages were delivered and answered in order!
  await app.press("id:sidebar-workspaces >> text:make a plan");
  await app.waitFor("text:also update the readme", { timeout: 10000 });
  await app.waitFor("label:Send", { timeout: 10000 });
  expect(app.count("label:Conversation >> label:Edit queued message")).toBe(0);
  const finalTexts = app.texts();
  expect(finalTexts).toContain("make a plan");
  expect(finalTexts).toContain("keep the changelog in step");
  expect(finalTexts).toContain("also update the readme");
  expect(finalTexts.indexOf("keep the changelog in step")).toBeLessThan(finalTexts.indexOf("also update the readme"));
}, 90000);

test("displays the sent user bubble before any thinking or writing indicator on every frame", async () => {
  const findPhrase = (texts: string[], phrase: string): number => {
    const direct = texts.lastIndexOf(phrase);
    if (direct >= 0) return direct;
    const glyphs = [...phrase];
    for (let i = texts.length - glyphs.length; i >= 0; i--) {
      if (glyphs.every((ch, offset) => texts[i + offset]?.replace(/\u00a0/g, "") === ch)) return i;
    }
    return -1;
  };

  // `slow` spaces RPC records 400ms apart (`message_start(user)` arrives at ~800ms, after `submit`'s ~400ms),
  // exercising both the pre-echo staged window and the live streaming window.
  const app = await launch("slow", { locale: "zh-Hans-CN", clock: {} });
  await app.waitFor("text:今天要构建什么？");

  const assertChronologicalSend = async (promptText: string) => {
    await app.type("label:消息", promptText);
    await app.submit("label:消息");

    const statusLabels = ["正在思考", "正在回复", "正在处理"];
    let sawThinking = false;
    let sawWorking = false;
    for (let elapsed = 0; elapsed < 25_000; elapsed += 50) {
      expect(app.count(`label:对话 >> text:${promptText}`)).toBeGreaterThan(0);
      const allTexts = app.texts();
      // Slice before the composer's model pill so the TitleBar overlay's session title
      // (mounted after `<Chat>`) is excluded and `lastIndexOf` finds the bubble inside `<List>`.
      const composerAt = allTexts.indexOf("Sonnet 4.5");
      const chatTexts = composerAt >= 0 ? allTexts.slice(0, composerAt) : allTexts;
      const userAt = chatTexts.lastIndexOf(promptText);
      expect(userAt).toBeGreaterThanOrEqual(0);
      for (const label of statusLabels) {
        const statusAt = findPhrase(chatTexts, label);
        if (statusAt >= 0) {
          if (label === "正在思考") sawThinking = true;
          if (label === "正在处理") sawWorking = true;
          expect(userAt).toBeLessThan(statusAt);
        }
      }
      if (elapsed > 200 && app.shows("label:发送")) break;
      await app.wait(50);
    }
    // Before the run has a row Pip's line says it is thinking; from its first row on the turn's
    // header says the work, and the line keeps to Pip (no "正在回复" under a reply being written).
    expect(sawThinking).toBe(true);
    expect(sawWorking).toBe(true);
    await app.waitFor("label:发送");
  };

  // First message from the welcome stage, then an immediate follow-up while Pip is still celebrating.
  await assertChronologicalSend("第一条消息：先显示气泡再显示正在回复");
  await assertChronologicalSend("第二条消息：紧接着发送也要保持时间顺序");
  // Two bounded 25s virtual runs take up to ~5x real time on AppKit, plus launch and input.
}, 300000);

test("shows a message sent mid-run as a bubble in the conversation at once, and only once delivered", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor("text:Part 3 of the plan", { timeout: 30000 });

  // Sent while the reply still streams: the bubble joins the conversation under
  // the turn's rows at once — the only place it shows.
  await app.type("label:Message", "also check the tests");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:also check the tests", { timeout: 5000 });
  expect(app.count("label:Edit queued message")).toBe(1);
  // Its bubble reads as waiting in line, not said into the run yet.
  expect(app.count("label:Conversation >> label:Edit queued message")).toBe(1);

  // It lands after everything already said, where its echo will commit it.
  const queuedTexts = app.texts();
  const partAt = queuedTexts.map((text, at) => (/^Part \d+ of the plan$/.test(text) ? at : -1)).filter((at) => at >= 0);
  expect(queuedTexts.indexOf("also check the tests")).toBeGreaterThan(Math.max(...partAt));

  // Delivered in turn: the same bubble is answered — never a second copy of it, no waiting mark left.
  await app.waitFor("label:Send", { timeout: 60000 });
  expect(app.count("label:Conversation >> text:also check the tests")).toBe(1);
  expect(app.count("label:Edit queued message")).toBe(0);
  expect(app.count("label:Conversation >> label:Edit queued message")).toBe(0);
}, 90000);
