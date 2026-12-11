// The composer's slash menu, as a user meets it: `/` lists what can be run
// here, Enter and Tab confirm the marked command into the draft (a second
// Enter sends it), and Escape closes the menu. pipi is a shell over many
// engines: its own commands are the same on each, an engine's own are listed
// under its name, and a name the shell owns is the shell's whatever the engine
// calls its own.
//
//   nsh test Slash.test.tsx
import { expect, open, test } from "nsh/test";

const launch = (scenario = "welcome", locale = "en-US") =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale, storage: { "harness.scenario": scenario } });
type App = Awaited<ReturnType<typeof launch>>;

const MESSAGE = "label:Message";
const MENU = "label:Commands";
const draft = (app: App) => app.value(MESSAGE) ?? "";
/** The commands the menu lists, in order. */
const listed = (app: App) => app.texts().filter((text) => /^\/\S+$/.test(text));
const closed = (app: App) => app.waitUntil(() => app.count(MENU) === 0);

test("a slash lists pipi's own commands, then the agent's, and none of the plumbing", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  expect(listed(app)).toEqual(["/new", "/compact", "/model", "/name", "/copy", "/export", "/delegate", "/parallel", "/settings", "/fix-tests", "/skill:review"]);
  // Each says whose it is, and what it takes.
  expect(app.texts()).toContain("pipi");
  expect(app.texts()).toContain("Prompt");
  expect(app.texts()).toContain("Skill");
  expect(app.texts()).toContain("<agent> <task>");
  // The command pipi's Pi extension registers for itself is not the user's to run.
  expect(app.texts()).not.toContain("/pipi-runtime-mode");

  // Typing narrows it; a path is not a command.
  await app.type(MESSAGE, "fix");
  expect(listed(app)).toEqual(["/fix-tests"]);
  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/Users/pip/notes.txt");
  await closed(app);
});

test("Enter and Tab confirm the marked command; a second Enter sends it", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  await app.type(MESSAGE, "/fix");
  await app.waitFor(MENU);
  await app.keyboard.press("tab");
  expect(draft(app)).toBe("/fix-tests ");
  await closed(app);

  // First Enter confirms the highlighted command into the draft without sending; second Enter sends it.
  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/fix");
  await app.waitFor(MENU);
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/fix-tests ");
  await closed(app);
  expect(app.texts()).not.toContain("/fix-tests");

  await app.submit(MESSAGE);
  await app.waitUntil(() => draft(app) === "");
  await app.waitFor("text:/fix-tests");
});

test("pipi's commands run in the app and are never sent to the agent", async () => {
  const app = await launch("history");
  await app.waitFor("text:Here is the plan.");

  await app.type(MESSAGE, "/settings");
  await app.waitFor(MENU);
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/settings ");
  await closed(app);
  expect(app.count("id:settings-nav-agents")).toBe(0);
  await app.submit(MESSAGE);
  await app.waitFor("id:settings-nav-agents");
  expect(draft(app)).toBe("");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);

  await app.type(MESSAGE, "/model");
  await app.waitFor(MENU);
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/model ");
  await closed(app);
  expect(app.count("id:composer-run-engine-panel")).toBe(0);
  await app.submit(MESSAGE);
  await app.waitFor("id:composer-run-engine-panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);

  // Arguments follow Enter confirmation too; what a command takes is used, not sent as a message.
  await app.type(MESSAGE, "/name");
  await app.waitFor(MENU);
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/name ");
  await closed(app);
  await app.type(MESSAGE, "Release plan");
  await app.submit(MESSAGE);
  await app.waitFor("text:Release plan");
  expect(draft(app)).toBe("");

  // A name from another tool finds the command that does it here.
  await app.type(MESSAGE, "/clear");
  await app.waitFor(MENU);
  expect(listed(app)).toEqual(["/new"]);
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/new ");
  await closed(app);
  await app.submit(MESSAGE);
  await app.waitFor("text:What are we building?");
  expect(app.texts()).not.toContain("/clear");
  expect(app.texts()).not.toContain("/settings");
});

test("Escape closes the menu and leaves the draft; it stays closed until a new slash", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/fi");
  await app.waitFor(MENU);
  await app.keyboard.press("escape");
  await closed(app);
  expect(draft(app)).toBe("/fi");
  await app.type(MESSAGE, "x");
  expect(app.count(MENU)).toBe(0);
  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
});

test("during a run, Escape closes the menu and the run goes on", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "make a plan");
  await app.submit(MESSAGE);
  await app.waitFor("label:Stop");
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  await app.keyboard.press("escape");
  await closed(app);
  // The key was the menu's, not the run's: with the draft cleared, Stop is still there to press.
  await app.clear(MESSAGE);
  await app.waitFor("label:Stop");
});

test("a press on a row confirms it into the draft", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/fix");
  await app.waitFor(MENU);
  await app.press("text:/fix-tests");
  expect(draft(app)).toBe("/fix-tests ");
  await closed(app);
  expect(app.texts()).not.toContain("/fix-tests");

  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/del");
  await app.waitFor(MENU);
  await app.press("text:/delegate");
  expect(draft(app)).toBe("/delegate ");
  await app.waitFor("text:Claude Code");
});

test("the arrow keys go around the whole list, and the pointer moves the same mark", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  // Up from the first row is the last one, past what the menu shows at once.
  await app.keyboard.press("up");
  await app.keyboard.press("tab");
  expect(draft(app)).toBe("/skill:review ");

  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  expect(draft(app)).toBe("/model ");

  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  await app.hover("text:/copy");
  await app.keyboard.press("tab");
  expect(draft(app)).toBe("/copy ");
});

test("/delegate waits for its arguments and offers the agents it can name", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/del");
  await app.waitFor(MENU);
  // Confirming `/delegate` transitions straight into its agent options.
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/delegate ");
  await app.waitFor("text:Claude Code");
  expect(app.texts()).toContain("codex");
  await app.type(MESSAGE, "cl");
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/delegate claude ");
  await closed(app);
});

test("the slash key under a Chinese input method opens the menu, and Chinese finds the command", async () => {
  const app = await launch("welcome", "zh-CN");
  await app.waitFor("text:今天要构建什么？");
  await app.type("label:消息", "、");
  await app.waitFor("label:命令");
  expect(app.texts()).toContain("新建会话");
  expect(app.texts()).toContain("<智能体> <任务>");
  await app.type("label:消息", "压缩");
  expect(listed(app)).toEqual(["/compact"]);
  await app.submit("label:消息");
  expect(app.value("label:消息")).toBe("/compact ");
  await app.waitUntil(() => app.count("label:命令") === 0);

  await app.clear("label:消息");
  await app.type("label:消息", "、新建");
  await app.waitFor("label:命令");
  expect(listed(app)).toEqual(["/new"]);
  await app.keyboard.press("tab");
  expect(app.value("label:消息")).toBe("/new ");
  await app.waitUntil(() => app.count("label:命令") === 0);
});

test("Enter during IME composition does not confirm or send; ending composition or choosing a row resumes submits", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  await app.type(MESSAGE, "/fix");
  await app.waitFor(MENU);
  await app.compose(MESSAGE, "xiu");
  await app.keyboard.press("enter");
  await app.keyboard.press("mod+enter");
  expect(draft(app)).toBe("/fix");
  expect(app.count(MENU)).toBe(1);

  await app.compose(MESSAGE, "");
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/fix-tests ");
  await closed(app);
  expect(app.texts()).not.toContain("/fix-tests");

  await app.submit(MESSAGE);
  await app.waitUntil(() => draft(app) === "");
  await app.waitFor("text:/fix-tests");

  // Confirming a menu row mid-composition clears composing so the next submit still runs.
  await app.type(MESSAGE, "/settings");
  await app.waitFor(MENU);
  await app.compose(MESSAGE, "she");
  await app.press("label:Commands >> text:/settings");
  expect(draft(app)).toBe("/settings ");
  await closed(app);
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:settings-nav-agents");
});

test("another agent lists its own commands, and only what pipi can do on it", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-engine-claude");
  await app.waitFor("id:composer-run-apply");
  await app.press("id:composer-run-apply");
  await app.waitFor("text:Default");
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  // Compaction and HTML export are Pi's RPC; Pi's prompts are not this agent's. The engine reports a
  // `/clear`, a `/model` and a `/rename` of its own: the session, its name and the model are the shell's,
  // so those are not offered beside pipi's.
  expect(listed(app)).toEqual(["/new", "/model", "/name", "/copy", "/delegate", "/parallel", "/settings", "/security-review"]);
  expect(app.texts()).toContain("[path]");
  expect(app.texts().filter((text) => text === "Claude Code").length).toBeGreaterThan(0);
  await app.type(MESSAGE, "sec");
  await app.submit(MESSAGE);
  expect(draft(app)).toBe("/security-review ");
  await closed(app);
  await app.submit(MESSAGE);
  await app.waitUntil(() => draft(app) === "");
  await app.waitFor("text:/security-review");
  await app.waitFor("label:Send");

  // The engine's name for it finds the shell's command, and runs it even when typed in full with the menu closed:
  // the engine never gets a `/clear` that would empty its session behind the conversation on screen.
  await app.type(MESSAGE, "/clear");
  await app.waitFor(MENU);
  // (The command just sent is on screen too, as the message and the session's title.)
  expect(listed(app).filter((text) => text !== "/security-review")).toEqual(["/new"]);
  await app.keyboard.press("escape");
  await closed(app);
  await app.submit(MESSAGE);
  await app.waitFor("text:What are we building?");
  expect(draft(app)).toBe("");
  expect(app.texts()).not.toContain("/clear");
});

test("a command nothing here answers to says so, and goes to the agent as written", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/review-pr");
  await app.waitFor("text:No command by that name. Enter sends it to Pi as written.");
  expect(listed(app)).toEqual([]);
  // Escape puts the line away like the rest of the menu.
  await app.keyboard.press("escape");
  await closed(app);
  // Typing an unmatched command again and pressing Enter directly sends it as written.
  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/review-pr");
  await app.waitFor("text:No command by that name. Enter sends it to Pi as written.");
  await app.submit(MESSAGE);
  await app.waitUntil(() => draft(app) === "");
  await app.waitFor("text:/review-pr");
});

test("Escape with a menu open closes the menu first, never the docked details panel", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1400,
    height: 800,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_pip",
          title: "Pip",
          persona: true,
          personaId: "default",
          cwd: "/Users/pip/.pipi/persona",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          unreadCount: 0,
          loaded: true,
          depth: 0,
          createdAt: now - 80_000,
          lastActive: now - 80_000,
        },
      ]),
      "harness.triggers": JSON.stringify({ triggers: [], events: [] }),
    },
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");

  await app.type("label:Message", "/");
  await app.waitFor(MENU);
  await app.keyboard.press("escape");
  await closed(app);
  // The menu took the Esc — the docked inspector is still open.
  expect(app.count("id:persona-inspector-docked")).toBe(1);
}, 30000);
