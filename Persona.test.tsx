import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import wallpaperPicture from "./assets/brand/dmg-background@2x.png";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";

/** The identity panel (avatar, coat, name, engine, delete): the capsule opens the drawer, the drawer's gear opens the panel. */
async function openIdentity(app: App) {
  if (!app.shows("id:persona-info-drawer")) {
    await app.waitFor("id:persona-header-capsule");
    await app.press("id:persona-header-capsule");
    await app.waitUntil(() => app.shows("id:persona-info-drawer"));
  }
  await app.press("id:persona-drawer-settings");
}

async function verifyPersonaTabTitle(app: App, title: string) {
  // Persona chats have an identity capsule; a new coding tab exposes the Open Tabs list.
  await app.keyboard.press("mod+t");
  await app.waitFor("id:session-pill");
  await app.press("id:session-pill");
  await app.waitFor(`id:session-pill-tab-0 >> text:${title}`);
  await app.press("id:session-pill-tab-0");
  await app.waitFor(`id:persona-header >> text:${title}`);
}

// Multiple personal agents: sidebar creation, persona boundaries, the centered
// chat identity, rename propagation, custom avatar surfaces, and per-persona
// engine memory.
//
//   nsh test Persona.test.tsx

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi", ...storage },
  });

const weight = (app: any, selector: string) => (app.count(selector) ? app.spanStyle(selector).fontWeight : 0);

/** Send from the welcome stage only if the persona has no conversation yet. */
async function openPersonaConversation(app: any) {
  if (app.count("id:persona-welcome-engine")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header");
}

/**
 * How the conversation runs — engine, model, thinking — lives in the unified
 * identity panel behind the capsule. Headless checks read the selected row's
 * medium type weight rather than native submenu checkmarks.
 */
const RUN_PANEL = "persona-run-engine-panel";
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

function pickedWeight(app: any, selector: string): boolean {
  if (!app.count(selector)) return false;
  return Number(app.spanStyle(selector).fontWeight ?? 0) >= 500;
}

async function openRuns(app: any) {
  if (app.count(`id:${RUN_PANEL}`)) return;
  await openIdentity(app);
  await app.waitFor(`id:${RUN_PANEL}`);
}

async function closeRuns(app: any) {
  if (!app.count(`id:${RUN_PANEL}`)) return;
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count(`id:${RUN_PANEL}`) === 0, { timeout: 1500 }).catch(() => undefined);
}

/** The value checked in the shared engine panel: selected rows use the medium weight. */
function runValue(app: any, key: "engine" | "model" | "thinking"): string | undefined {
  if (key === "engine") {
    for (const [label, id] of Object.entries(ENGINE_IDS)) {
      if (pickedWeight(app, `id:persona-run-engine-${id} >> text:${label}`)) return label;
    }
    return undefined;
  }
  if (key === "model") {
    for (const [label, id] of Object.entries(MODEL_IDS)) {
      if (pickedWeight(app, `id:persona-run-model-${id} >> text:${label}`)) return label;
    }
    return undefined;
  }
  for (const label of THINKING_LABELS) {
    if (pickedWeight(app, `id:persona-run-thinking-${label.toLowerCase()} >> text:${label}`)) return label;
  }
  return undefined;
}

async function chooseRun(app: any, key: "engine" | "model" | "thinking", label: string) {
  await openRuns(app);
  if (key === "engine") {
    await app.press(`id:persona-run-engine-${ENGINE_IDS[label]}`);
    await app.waitFor("id:persona-run-apply");
    await app.press("id:persona-run-apply");
    await openRuns(app);
  } else if (key === "model") {
    await app.press(`id:persona-run-model-${MODEL_IDS[label]}`);
  } else {
    await app.press(`id:persona-run-thinking-${label.toLowerCase()}`);
  }
  await app.waitUntil(() => runValue(app, key) === label);
}

test("creating personal agents keeps each in the top persona area and their work in projects", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 80_000,
        lastActive: now - 10_000,
      },
      {
        id: "s_researcher",
        title: "Researcher",
        titleLocked: true,
        persona: true,
        personaId: "researcher",
        cwd: "/Users/pip/.pipi/personas/researcher",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 70_000,
        lastActive: now - 9_000,
      },
      {
        id: "s_persona_work",
        title: "Survey parser options",
        titleLocked: true,
        parentId: "s_researcher",
        cwd: "/Users/pip/code/pipi",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 1,
        createdAt: now - 20_000,
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");

  // Existing personas stand in the Super Agents list; their folders never become projects.
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  expect(app.count("id:sidebar-persona-researcher >> text:Researcher")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:persona")).toBe(0);
  expect(app.count("id:sidebar-workspaces >> text:personas")).toBe(0);

  // Work a persona started is a normal project row at the same level as user work.
  expect(app.count("id:sidebar-workspaces >> text:Survey parser options")).toBe(1);

  // The creation affordance opens a compact form; a name and optional role become a new persona.
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.type("id:persona-description-input", "A careful researcher");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitFor("id:persona-welcome-avatar");
  expect(app.count("id:persona-header")).toBe(0);
  expect(app.count("id:persona-starter-capsules")).toBe(0);
  expect(app.texts()).toContain("Hey, I'm Nova.");
  expect(app.texts()).toContain("A careful researcher");
  await openPersonaConversation(app);
  expect(app.count("id:persona-starter-capsules")).toBe(0);
  expect(app.count("id:sidebar-persona-nova >> text:Nova")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:personas")).toBe(0);
  expect(app.count("id:sidebar-workspaces >> text:nova")).toBe(0);

  // Opening another persona keeps the first one intact rather than replacing it.
  await app.press("id:sidebar-persona-researcher");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Researcher") > 0);
  expect(app.count("id:sidebar-persona-nova >> text:Nova")).toBe(1);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
});


test("the creation panel picks a coat, preset, image and engine in one pass", async () => {
  const app = await launch({ "harness.pickedImage": wallpaperPicture.url });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  expect(app.count("id:create-preview-avatar")).toBe(1);
  expect(app.count("id:persona-create-coat-picker")).toBe(0);
  expect(app.count("id:persona-engine-claude")).toBe(0);
  expect(app.count("id:persona-look-row")).toBe(1);
  expect(app.count("id:persona-engine-row")).toBe(1);

  await app.press("id:persona-look-row");
  await app.waitFor("id:persona-create-coat-picker");
  await app.press("id:persona-create-coat-shiba");
  await app.press("id:persona-create-upload-image");
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");

  await app.press("id:persona-preset-coding");
  expect(app.value("id:persona-description-input")).toBe("A pragmatic pair programmer who knows my projects.");
  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-model-list");
  await app.press("id:persona-engine-claude");
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);

  // The empty stage already wears the uploaded photograph and the concise role line;
  // the chosen engine is bound before the first message.
  await app.waitFor("text:Hey, I'm Nova.");
  expect(app.texts()).toContain("A pragmatic pair programmer who knows my projects.");
  expect(app.count("id:persona-welcome-avatar >> label:Super Agent avatar")).toBe(1);
  // The engine was bound before the first message; the identity is where it is read.
  await openPersonaConversation(app);
  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Claude Code");
  await closeRuns(app);
});

test("the unified persona panel renames and puts a custom avatar on every persona surface", async () => {
  const app = await launch({ "harness.scenario": "stream", "harness.pickedImage": wallpaperPicture.url });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Nova") > 0);

  // Rename inside the unified panel; sidebar and tab follow the daemon title.
  await openIdentity(app);
  await app.waitFor("id:persona-panel");
  await app.clear("id:persona-name-input");
  await app.type("id:persona-name-input", "Nebula");
  await app.submit("id:persona-name-input");
  await app.waitUntil(() => app.count("id:sidebar-persona-nova >> text:Nebula") === 1);
  expect(app.count("id:persona-header >> text:Nebula")).toBe(1);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  await verifyPersonaTabTitle(app, "Nebula");

  // Escape closes the panel; an empty draft is never submitted as a name.
  await openIdentity(app);
  await app.waitFor("id:persona-name-input");
  await app.clear("id:persona-name-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  expect(app.count("id:persona-header >> text:Nebula")).toBe(1);
  expect(app.count("id:sidebar-persona-nova >> text:Nebula")).toBe(1);

  // Clicking outside is a focus loss: the panel closes and a valid draft commits.
  await openIdentity(app);
  await app.waitFor("id:persona-name-input");
  await app.clear("id:persona-name-input");
  await app.type("id:persona-name-input", "Nova Prime");
  // The panel is the window's layer now: the press outside it is the layer's scrim.
  await app.press("id:persona-settings-modal-scrim", { position: { x: 8, y: 8 } });
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  expect(app.count("id:persona-header >> text:Nova Prime")).toBe(1);
  expect(app.count("id:sidebar-persona-nova >> text:Nova Prime")).toBe(1);

  // Choosing an image uses the native picker answer and exposes image-backed avatars
  // in the centered header and the pinned sidebar row (the mascot itself has no such label).
  expect(app.count("label:Super Agent avatar")).toBe(0);
  await openIdentity(app);
  await app.waitFor("id:persona-avatar-picker");
  await app.press("id:persona-avatar-choose-image");
  await app.waitUntil(() => app.count("label:Super Agent avatar") >= 2, { timeout: 5000 });
  expect(app.count("id:persona-header-avatar")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);

  // The same image backs the working footer, each delivered message avatar, and
  // the click-open status card — never only the centered header.
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("id:pip-active-avatar");
  expect(app.count("label:Super Agent avatar")).toBeGreaterThanOrEqual(3);
  await app.waitUntil(() => app.count("id:pip-message-avatar") > 0, { timeout: 20_000 });
  expect(app.count("label:Super Agent avatar")).toBeGreaterThanOrEqual(3);
  await app.press("id:pip-message-avatar");
  await app.waitFor("id:pip-status-card");
  expect(app.count("id:pip-status-card >> label:Super Agent avatar")).toBe(1);
  await app.keyboard.press("escape");

  // Presets and the photograph are one avatar choice: the photograph reads as chosen,
  // and picking a preset makes it the face on every surface again.
  await openIdentity(app);
  await app.waitFor("id:persona-avatar-picker");
  expect(app.accessibility("id:persona-avatar-choose-image")?.selected).toBe(true);
  expect(app.accessibility("id:persona-coat-shiba")?.selected).toBe(false);
  await app.press("id:persona-coat-shiba");
  expect(app.count("id:persona-avatar-picker")).toBe(1);
  await app.waitUntil(() => app.count("label:Super Agent avatar") === 0);
  await app.waitUntil(() => app.accessibility("id:persona-coat-shiba")?.selected === true);
  expect(app.accessibility("id:persona-avatar-choose-image")?.selected).toBe(false);
  await app.keyboard.press("escape");
});

test("a daemon-pushed avatar and clearAvatar update an open conversation's message bubbles live", async () => {
  const push = (patch: Record<string, unknown>) => encodeURIComponent(JSON.stringify(patch));
  const app = await launch({
    "harness.then": `1800:persona:default:${push({ avatar: personaAvatarFixture.url })};12000:persona:default:${push({ avatar: null })}`,
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);

  await app.type("label:Message", "hello there");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:pip-message-avatar") > 0, { timeout: 20_000 });

  await app.waitUntil(() => app.count("id:pip-message-avatar >> label:Super Agent avatar") > 0, { timeout: 6000 });
  await app.waitUntil(() => app.count("id:pip-message-avatar >> label:Super Agent avatar") === 0, { timeout: 14000 });

  await app.press("id:sidebar-recents >> text:Look around and tell me what this project is");
  await app.waitUntil(() => app.count("id:persona-header") === 0);
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:persona-header") === 1);
  expect(app.count("id:pip-message-avatar >> label:Super Agent avatar")).toBe(0);
});

test("a custom persona avatar is the running cue in the sidebar and the tab strip", async () => {
  const now = Date.now();
  const base = {
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    unread: false,
    loaded: true,
    createdAt: now,
    lastActive: now,
  };
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([
      {
        ...base,
        id: "s_nebula",
        persona: true,
        personaId: "nebula",
        coat: "shiba",
        avatar: personaAvatarFixture.url,
        title: "Nebula",
        titleLocked: true,
        cwd: "/Users/pip/.pipi/personas/nebula",
        status: "idle",
        depth: 0,
      },
      {
        ...base,
        id: "s_nebula_work",
        title: "Refactor the transcript reducer",
        file: "/sessions/two.jsonl",
        parentId: "s_nebula",
        initiator: "s_nebula",
        upstreamInitiator: "s_nebula",
        status: "working",
        depth: 1,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");

  for (const group of ["sidebar-workspaces", "sidebar-recents"]) {
    expect(app.count(`id:${group} >> id:sidebar-running-persona-nebula`)).toBe(1);
    expect(app.count(`id:${group} >> id:sidebar-running-persona-nebula >> label:Super Agent avatar`)).toBe(1);
  }

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("label:Refactor the transcript reducer");
  await app.press("id:session-pill");
  await app.waitFor("id:session-pill-tab-0");
  expect(app.count("id:session-pill-tab-0 >> id:tab-running-persona-nebula")).toBe(1);
  expect(app.count("id:session-pill-tab-0 >> id:tab-running-persona-nebula >> label:Super Agent avatar")).toBe(1);
});


test("a daemon-pushed persona rename and avatar refresh the sidebar, header and tab live", async () => {
  const now = Date.now();
  const patch = encodeURIComponent(
    JSON.stringify({
      title: "Nova Prime",
      avatar: personaAvatarFixture.url,
      description: "A researcher with a new face.",
    }),
  );
  const app = await launch({
    "harness.then": `2000:persona:s_nova:${patch}`,
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_nova",
        title: "Nova",
        titleLocked: true,
        persona: true,
        personaId: "nova",
        coat: "calico",
        cwd: "/Users/pip/.pipi/personas/nova",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 10_000,
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.count("id:sidebar-persona-nova >> text:Nova") === 1, { timeout: 5000 });

  await app.waitUntil(() => app.count("id:sidebar-persona-nova >> text:Nova Prime") === 1, { timeout: 5000 });
  expect(app.count("id:sidebar-persona-nova >> text:Nova")).toBe(0);
  await app.wait(100);
  await app.waitUntil(() => app.count("id:sidebar-persona-nova >> label:Super Agent avatar") === 1, { timeout: 5000 });

  await app.press("id:sidebar-persona-nova");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Nova Prime") > 0);
  expect(app.count("id:persona-header >> text:Nova")).toBe(0);
  expect(app.accessibility("id:persona-header-avatar")?.label).toBe("Super Agent avatar");
  await verifyPersonaTabTitle(app, "Nova Prime");
});

test("engine choices are remembered independently for each personal agent", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // Create a second persona, then switch only it to Claude Code.
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await openPersonaConversation(app);
  await chooseRun(app, "engine", "Claude Code");

  // The default Pip still opens on Pi, while Nova returns to Claude Code.
  await closeRuns(app);
  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Pip") > 0);
  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Pi");

  await closeRuns(app);
  await app.press("id:sidebar-persona-nova");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Nova") > 0);
  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Claude Code");
});


test("model and thinking choices drift independently per personal agent", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // Pip chooses GPT-5.1 + High in its own scope.
  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await chooseRun(app, "model", "GPT-5.1");
  await chooseRun(app, "thinking", "High");
  await closeRuns(app);

  // A new persona begins in its own preference scope, then drifts independently:
  // Nova's DeepSeek pick never rewrites Pip's GPT/High.
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await openPersonaConversation(app);
  await openRuns(app);
  expect(runValue(app, "model")).toBe("Claude Sonnet 4.5");
  expect(runValue(app, "thinking")).not.toBe("High");

  await chooseRun(app, "model", "DeepSeek Chat");
  await closeRuns(app);

  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Pip") > 0);
  await openRuns(app);
  expect(runValue(app, "model")).toBe("GPT-5.1");
  expect(runValue(app, "thinking")).toBe("High");
  await closeRuns(app);

  await app.press("id:sidebar-persona-nova");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Nova") > 0);
  await openRuns(app);
  expect(runValue(app, "model")).toBe("DeepSeek Chat");
  expect(runValue(app, "thinking")).not.toBe("High");
});


test("legacy Pip preferences migrate into the default persona scope unchanged", async () => {
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      defaultAgentId: "pi",
      agentSessionChoices: { pi: { model: { provider: "openai", id: "gpt-5.1" }, thinkingLevel: "high" } },
    }),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await openRuns(app);
  expect(runValue(app, "model")).toBe("GPT-5.1");
  expect(runValue(app, "thinking")).toBe("High");
});

test("delete is protected on the default persona and removes a confirmed custom persona", async () => {
  const ENGINES = ["pi", "claude", "codex", "devin", "copilot", "antigravity"];
  const app = await launch({ "harness.agents": JSON.stringify(ENGINES) });
  await app.waitFor("text:What are we building?");

  // The built-in Pip is never deletable, while the lightweight file actions remain.
  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await openIdentity(app);
  await app.waitFor("id:persona-panel");
  expect(app.layout("id:persona-panel")?.width).toBe(609);
  expect(app.layout("id:persona-avatar-picker")?.width).toBe(268);
  expect(app.layout("id:persona-engine-panel-host")?.width).toBe(340);
  const firstCoat = app.layout("id:persona-coat-ghost")!;
  const seventhCoat = app.layout("id:persona-coat-siamese")!;
  const eighthCoat = app.layout("id:persona-coat-shiba")!;
  expect(seventhCoat.y).toBe(firstCoat.y);
  expect(eighthCoat.y).toBeGreaterThan(firstCoat.y);
  // The drawer behind the layer holds PERSONA.md, so the layer
  // carries no footer of file doors — and no Save, no description.
  expect(app.count("id:persona-panel-footer")).toBe(0);
  expect(app.count("id:persona-open-persona-md")).toBe(0);
  expect(app.count("id:persona-new-conversation")).toBe(0);
  expect(app.count("id:persona-name-save")).toBe(0);
  expect(app.count("id:persona-description")).toBe(0);
  expect(app.count("id:persona-delete-button")).toBe(0);
  // The identity wing is pure identity now; the right wing owns the adaptive
  // engine pills, with the close control beside their first row rather than over them.
  expect(app.count("id:persona-run-engine-island")).toBe(0);
  expect(app.count("id:persona-engine-picker")).toBe(0);
  expect(app.count("id:persona-run-engine-chips")).toBe(0);
  const wing = app.layout("id:persona-avatar-picker")!;
  const host = app.layout("id:persona-engine-panel-host")!;
  for (const id of ENGINES) {
    expect(app.count(`id:persona-avatar-picker >> id:persona-run-engine-${id}`)).toBe(0);
    expect(app.count(`id:persona-engine-panel-host >> id:persona-run-engine-${id}`)).toBe(1);
    const chip = app.layout(`id:persona-run-engine-${id}`)!;
    expect(chip.x).toBeGreaterThanOrEqual(host.x);
    expect(chip.x + chip.width).toBeLessThanOrEqual(host.x + host.width);
  }
  expect(wing.width).toBe(268);
  expect(app.accessibility("id:persona-run-engine-pi")?.selected).toBe(true);
  expect(app.count("id:persona-run-engine-pills")).toBe(1);
  expect(app.count("id:persona-run-engine-title")).toBe(0);
  const close = app.layout("id:persona-panel-close")!;
  const firstChip = app.layout("id:persona-run-engine-pi")!;
  expect(Math.abs(close.y + close.height / 2 - (firstChip.y + firstChip.height / 2))).toBeLessThanOrEqual(1);
  expect(close.x + close.width).toBeLessThanOrEqual(host.x + host.width + 1);
  expect(app.count("id:persona-run-model-list")).toBe(1);
  // Its own close button puts it away.
  await app.press("id:persona-panel-close");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  await openIdentity(app);
  await app.waitFor("id:persona-panel");
  await app.press("id:persona-settings-modal-scrim", { position: { x: 8, y: 8 } });
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  await openIdentity(app);
  await app.waitFor("id:persona-panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);

  // A custom persona can be deleted only through the confirmation dialog; its row
  // and header leave while the protected default Pip remains.
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await openPersonaConversation(app);
  expect(app.count("id:sidebar-persona-nova")).toBe(1);

  app.onDialog(() => "Delete");
  await openIdentity(app);
  await app.waitFor("id:persona-delete-button");
  await app.press("id:persona-delete-button");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0]?.title).toBe("Delete this Super Agent?");
  await app.waitUntil(() => app.count("id:sidebar-persona-nova") === 0);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  expect(app.count("id:persona-header")).toBe(0);
});

test("sidebar Super Agent rows rename inline, protect Pip, and deletion closes split while pruning order", async () => {
  const now = Date.now();
  const seed = (personaId: string, title: string) => ({
    id: `s_${personaId}`,
    title,
    titleLocked: true,
    persona: true,
    personaId,
    cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now,
    lastActive: now,
  });
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([seed("default", "Pip"), seed("nova", "Nova")]),
    "pipi.prefs.v1": JSON.stringify({ personaOrder: ["default", "nova"] }),
  });
  await app.waitFor("id:sidebar-persona-nova");

  await app.rightClick("id:sidebar-pip");
  expect(app.menu()?.some((item) => item.label === "Rename…")).toBe(true);
  expect(app.menu()?.some((item) => item.label === "Delete Super Agent…")).toBe(false);
  await app.closeMenu();

  await app.rightClick("id:sidebar-persona-nova");
  await app.chooseMenuItem("Rename…");
  await app.waitFor("id:sidebar-persona-rename-nova");
  await app.clear("id:sidebar-persona-rename-nova");
  await app.type("id:sidebar-persona-rename-nova", "Nebula");
  await app.submit("id:sidebar-persona-rename-nova");
  await app.waitFor("id:sidebar-persona-nova >> text:Nebula");

  await app.rightClick("id:sidebar-persona-nova");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Nebula.");

  app.onDialog(() => "Delete");
  await app.rightClick("id:sidebar-persona-nova");
  await app.chooseMenuItem("Delete Super Agent…");
  await app.waitUntil(() => app.count("id:sidebar-persona-nova") === 0);
  expect(app.count("id:split-pane")).toBe(0);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  await app.waitUntil(() => JSON.stringify((JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { personaOrder?: string[] }).personaOrder) === JSON.stringify(["default"]));
});

test("a persona the daemon already holds is adopted instead of started again", async () => {
  const now = Date.now();
  const personaSeed = (id: string, personaId: string, title: string, cwd: string) => ({
    id,
    title,
    titleLocked: true,
    persona: true,
    personaId,
    cwd,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 80_000,
    lastActive: now - 10_000,
  });
  // The daemon's registry holds both personas but never pushed them to this
  // window — the mirror the sidebar reads knows nothing of them (the shape a
  // push filtered or lost across a restart leaves).
  const app = await launch({
    "harness.unannouncedDaemonSessions": JSON.stringify([
      personaSeed("s_pip", "default", "Pip", "/Users/pip/.pipi/persona"),
      personaSeed("s_nova", "nova", "Nova", "/Users/pip/.pipi/personas/nova"),
    ]),
  });
  await app.waitFor("text:What are we building?");

  // Pressing Pip's pinned row must adopt the held session, not start a duplicate.
  await app.press("id:sidebar-pip");
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Pip") > 0);
  expect(app.texts().filter((t) => t.includes("already runs as") || t.includes("启动失败"))).toEqual([]);

  // Creating a persona whose id the daemon already holds adopts it too —
  // the toast this used to raise was "Nova 启动失败: the personal agent already runs as s_nova".
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitUntil(() => app.count("id:sidebar-persona-nova") === 1);
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-header >> text:Nova") > 0);
  expect(app.texts().filter((t) => t.includes("already runs as") || t.includes("启动失败"))).toEqual([]);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
});

test("a custom persona start upgrades a deferred stale daemon instead of colliding with Pip", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.legacyPersonaDaemon": "1",
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_legacy_pip",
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
        createdAt: now - 80_000,
        lastActive: now - 10_000,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "nsh");
  await app.type("id:persona-description-input", "Native shell helper");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitUntil(() => app.count("id:sidebar-persona-nsh") === 1);

  expect(app.count("id:sidebar-persona-nsh >> text:nsh")).toBe(1);
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  expect(app.texts().filter((t) => t.includes("already runs as") || t.includes("could not start") || t.includes("finishing an update"))).toEqual([]);
});


test("a Pip attach finishing behind Settings still counts its background reply", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.startDelay": "1200",
    "harness.pace": "90",
    "harness.reply": "hidden attach reply",
    "harness.then": "5000:send:hidden attach",
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        file: "/sessions/pip.jsonl",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        unreadCount: 0,
        loaded: false,
        depth: 0,
        createdAt: now - 80_000,
        lastActive: now - 1_000,
      },
    ]),
  });

  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.waitUntil(() => app.count("id:sidebar-pip-unread >> text:1") === 1, { timeout: 12_000 });
}, 90000);

test("an attached Pip hidden behind Settings counts a settling reply, then reading it clears", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.pace": "90",
    "harness.reply": "Pip background reply",
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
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
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("label:Message");

  // Settling in the conversation being viewed is read already: no numeric badge.
  await app.type("label:Message", "first visible check");
  await app.submit("label:Message");
  await app.waitUntil(() => app.texts().includes("Pip background reply"), { timeout: 12_000 });
  expect(app.count("id:sidebar-pip-unread")).toBe(0);

  // Settings keeps the same chat attached but covers it. The daemon is told the
  // session is no longer visible, so a reply settling underneath counts.
  await app.type("label:Message", "second hidden check");
  await app.submit("label:Message");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.waitUntil(() => app.count("id:sidebar-pip-unread >> text:1") === 1, { timeout: 12_000 });

  // Returning to the visible conversation reads it both optimistically and in the daemon.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  await app.waitUntil(() => app.count("id:sidebar-pip-unread") === 0);
});

test("personal agent rows show numeric unread badges while coding sessions keep quiet dots", async () => {
  const now = Date.now();
  const base = {
    titleLocked: true,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    loaded: true,
    depth: 0,
  };
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({ pinnedPersonalAgentIds: [] }),
    "harness.daemonSessions": JSON.stringify([
      {
        ...base,
        id: "s_pip",
        title: "Pip",
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        status: "working",
        unread: true,
        unreadCount: 2,
        createdAt: now - 80_000,
        lastActive: now - 1_000,
      },
      {
        ...base,
        id: "s_researcher",
        title: "Researcher",
        persona: true,
        personaId: "researcher",
        cwd: "/Users/pip/.pipi/personas/researcher",
        status: "idle",
        unread: true,
        unreadCount: 120,
        createdAt: now - 70_000,
        lastActive: now - 900,
      },
      {
        ...base,
        id: "s_legacy",
        title: "Legacy",
        persona: true,
        personaId: "legacy",
        cwd: "/Users/pip/.pipi/personas/legacy",
        status: "idle",
        unread: true,
        createdAt: now - 65_000,
        lastActive: now - 850,
      },
      {
        ...base,
        id: "s_coding",
        title: "Look around and tell me what this project is",
        cwd: "/Users/pip/code/pipi",
        file: "/sessions/one.jsonl",
        status: "idle",
        unread: true,
        unreadCount: 5,
        createdAt: now - 60_000,
        lastActive: now - 800,
      },
    ]),
  });
  await app.waitFor("id:sidebar-pip");

  // Personal agents count in numbers, even while the left avatar is working;
  // ordinary coding sessions still carry only the quiet dot, never a number.
  expect(app.count("id:sidebar-pip-unread >> text:2")).toBe(1);
  expect(app.count("label:2 unread messages")).toBe(1);
  expect(app.count("id:sidebar-persona-researcher-unread >> text:99+")).toBe(1);
  expect(app.count("label:120 unread messages")).toBe(1);
  expect(app.count("id:sidebar-persona-legacy-unread >> text:1")).toBe(1);
  expect(app.count("id:sidebar-session-unread")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:sidebar-session-unread >> text:5")).toBe(0);

  const pipBadge = app.layout("id:sidebar-pip-unread")!;
  const cappedBadge = app.layout("id:sidebar-persona-researcher-unread")!;
  const legacyBadge = app.layout("id:sidebar-persona-legacy-unread")!;
  const axis = (() => {
    const plus = app.layout("id:sidebar-create")!;
    return plus.x + plus.width;
  })();
  expect(Math.round(pipBadge.height)).toBe(18);
  expect(Math.round(pipBadge.width)).toBe(18);
  expect(cappedBadge.width).toBeGreaterThan(pipBadge.width);
  expect(cappedBadge.height).toBeLessThanOrEqual(app.layout("id:sidebar-persona-researcher")!.height);
  for (const badge of [pipBadge, cappedBadge, legacyBadge]) {
    expect(Math.abs(badge.x + badge.width - axis)).toBeLessThanOrEqual(1);
  }
  const recentStatus = app.layout("id:sidebar-recents >> id:sidebar-session-unread")!;
  expect(Math.abs(recentStatus.x + recentStatus.width - axis)).toBeLessThanOrEqual(1);

  // Opening the person agent clears optimistically; the outgoing badge does not linger.
  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.count("id:sidebar-persona-researcher-unread") === 0);
});

test("the unread capsule scales with interface type without clipping", async () => {
  const now = Date.now();
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({ fontSizes: { ui: 16, reading: 100, code: 0 }, pinnedPersonalAgentIds: [] }),
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: true,
        unreadCount: 8,
        loaded: true,
        depth: 0,
        createdAt: now - 80_000,
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("id:sidebar-pip-unread");
  const badge = app.layout("id:sidebar-pip-unread")!;
  const row = app.layout("id:sidebar-pip")!;
  expect(Math.round(badge.height)).toBe(21);
  expect(Math.round(badge.width)).toBe(21);
  expect(badge.height).toBeLessThan(row.height);
  expect(app.spanStyle("id:sidebar-pip-unread >> text:8").fontSize).toBe(12);
});

test("the unread capsule shares the section's trailing axis and swaps with the row actions", async () => {
  const now = Date.now();
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({ pinnedPersonalAgentIds: [] }),
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: true,
        unreadCount: 12,
        loaded: true,
        depth: 0,
        createdAt: now - 80_000,
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("id:sidebar-pip-unread");
  expect(app.count("id:sidebar-pip-unread >> text:12")).toBe(1);
  expect(app.count("text:Super Agents")).toBe(1);

  const badgeBefore = app.layout("id:sidebar-pip-unread")!;
  const rowBefore = app.layout("id:sidebar-pip")!;
  const plus = app.layout("id:sidebar-create")!;
  const axis = plus.x + plus.width;
  expect(Math.abs(badgeBefore.x + badgeBefore.width - axis)).toBeLessThanOrEqual(1);
  expect(app.viewStyle("id:sidebar-pip-actions")?.effectiveOpacity).toBe(0);

  await app.hover("id:sidebar-pip");
  const actions = app.layout("id:sidebar-pip-actions")!;
  expect(Math.abs(actions.x + actions.width - axis)).toBeLessThanOrEqual(1);
  expect(app.viewStyle("id:sidebar-pip-actions")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:sidebar-pip-unread")?.effectiveOpacity).toBe(0);
  expect(app.layout("id:sidebar-pip")).toEqual(rowBefore);

  await app.press("id:sidebar-pip-actions");
  await app.waitUntil(() => Boolean(app.menu()));
  expect(app.menu()?.some((item) => item.label === "Rename…")).toBe(true);
  await app.hover("text:Workspaces");
  expect(app.viewStyle("id:sidebar-pip-actions")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:sidebar-pip-unread")?.effectiveOpacity).toBe(0);
  await app.closeMenu();
});

test("switching between personal agents never pairs one persona's rows with the other's header", async () => {
  const now = Date.now();
  const personaSeed = (id: string, personaId: string, title: string, cwd: string) => ({
    id,
    title,
    titleLocked: true,
    persona: true,
    personaId,
    cwd,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 80_000,
    lastActive: now - 10_000,
  });
  const app = await launch({
    "harness.scenario": "stream",
    "harness.startDelay": "1200",
    "harness.daemonSessions": JSON.stringify([
      personaSeed("s_researcher", "researcher", "Researcher", "/Users/pip/.pipi/personas/researcher"),
      personaSeed("s_writer", "writer", "Writer", "/Users/pip/.pipi/personas/writer"),
    ]),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.type("label:Message", "alpha persona note");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:alpha persona note");
  await app.waitUntil(() => app.count("id:persona-header >> text:Researcher") > 0, { timeout: 5000 });

  await app.press("id:sidebar-persona-writer");
  const mismatches: string[] = [];
  let writerLanded = false;
  for (let elapsed = 0; elapsed < 3600; elapsed += 16) {
    const alphaRows = app.count("label:Conversation >> text:alpha persona note") > 0;
    const researcherHeader = app.count("id:persona-header >> text:Researcher") > 0;
    const writerHeader = app.count("id:persona-header >> text:Writer") > 0;
    const writerWelcome = app.count("text:Hey, I'm Writer.") > 0;
    const writerIdentity = writerHeader || writerWelcome;
    if (alphaRows && writerIdentity) mismatches.push(`alpha rows with Writer identity at ${elapsed}ms`);
    if (!alphaRows && researcherHeader && writerLanded) mismatches.push(`Researcher header after Writer landed at ${elapsed}ms`);
    if (writerIdentity && !alphaRows) writerLanded = true;
    await app.wait(16);
  }
  expect(writerLanded).toBe(true);
  expect(mismatches).toEqual([]);
}, 120000);

test("cross-engine preview cancels cleanly with the original capsule or Escape", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "stay on Pi");
  await app.submit("label:Message");
  await app.waitFor("label:Send");

  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Pi");
  await app.press("id:persona-run-engine-claude");
  await app.waitFor("id:persona-run-apply");

  // Clicking the live engine's capsule is the explicit zero-side-effect cancel.
  await app.press("id:persona-run-engine-pi");
  await app.waitUntil(() => app.count("id:persona-run-apply") === 0);
  expect(app.count("text:Switched agent from Pi to Claude Code")).toBe(0);
  expect(runValue(app, "engine")).toBe("Pi");

  // Escape after browsing cross-engine likewise commits nothing and inserts no handoff divider.
  await app.press("id:persona-run-engine-claude");
  await app.waitFor("id:persona-run-apply");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count(`id:${RUN_PANEL}`) === 0, { timeout: 1500 }).catch(() => undefined);
  expect(app.count("text:Switched agent from Pi to Claude Code")).toBe(0);

  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Pi");
  await closeRuns(app);
});

test("Dynamic Island creation dialog handles folded summary, single engine, direct pills, effort/config, many-model search, cold skeleton prewarm, and isolated persona prefs", async () => {
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const mkModel = (provider: string, id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    api: provider,
    provider,
    reasoning: true,
    input: ["text", "image"],
    cost: zeroCost,
    ...extra,
  });

  const manyPiModels = [
    mkModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
    mkModel("anthropic", "claude-opus-4-5", "Claude Opus 4.5"),
    mkModel("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5"),
    mkModel("openai", "gpt-5.1", "GPT-5.1"),
    mkModel("openai", "gpt-5.1-mini", "GPT-5.1 Mini"),
    mkModel("openai", "o4-mini", "o4-mini"),
    mkModel("google", "gemini-2.5-pro", "Gemini 2.5 Pro"),
    mkModel("google", "gemini-2.5-flash", "Gemini 2.5 Flash"),
    mkModel("deepseek", "deepseek-chat", "DeepSeek Chat", { reasoning: false }),
    mkModel("deepseek", "deepseek-reasoner", "DeepSeek R1"),
  ];

  const claudeModels = [
    mkModel("claude-code", "claude-opus-4-6", "Claude Opus 4.6", { effortLevels: ["low", "medium", "high", "max"] }),
    mkModel("claude-code", "claude-sonnet-4-6", "Claude Sonnet 4.6", { effortLevels: ["low", "medium", "high"] }),
    mkModel("claude-code", "claude-haiku-4-5", "Claude Haiku 4.5", { reasoning: false }),
  ];

  const agyModels = [
    mkModel("antigravity", "gemini-4-neon", "Gemini 4 Neon", { effortLevels: ["low", "medium", "high"] }),
    mkModel("antigravity", "claude-opus-4-6", "Claude Opus 4.6", { effortLevels: ["medium", "high"] }),
  ];

  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "claude", "devin", "antigravity"]),
    "harness.catalogs": JSON.stringify({
      pi: {
        models: manyPiModels,
        thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
      },
      claude: {
        models: claudeModels,
        thinkingLevels: ["off", "low", "medium", "high", "max"],
        modelConfigs: [
          {
            id: "speed",
            name: "Speed",
            type: "select",
            currentValue: "standard",
            options: [
              { value: "standard", name: "Standard" },
              { value: "fast", name: "Fast" },
            ],
          },
        ],
      },
    }),
    "harness.prewarmCatalogs": JSON.stringify({
      antigravity: {
        delayMs: 320,
        catalog: {
          models: agyModels,
          thinkingLevels: ["low", "medium", "high"],
        },
      },
    }),
    "pipi.prefs.v1": JSON.stringify({
      onboardingCompleted: true,
      agentSessionChoices: {
        claude: {
          model: { provider: "claude-code", id: "claude-opus-4-6" },
          thinkingLevel: "max",
          modelConfigs: { speed: "standard" },
        },
      },
    }),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");

  // The compact main page exposes engine details only behind its summary row.
  expect(app.count("id:persona-engine-island")).toBe(0);
  expect(app.count("id:persona-engine-summary")).toBe(0);
  expect(app.count("id:persona-engine-wing")).toBe(0);
  expect(app.count("id:persona-engine-row")).toBe(1);
  expect(app.count("id:create-preview-name")).toBe(1);

  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-model-list");
  expect(app.count("id:persona-model-search")).toBe(1);
  expect(app.count("id:persona-thinking-segmented")).toBe(1);

  // Inline search filters the model list live without any secondary popover.
  await app.type("id:persona-model-search", "o4");
  await app.waitUntil(() => app.count("id:persona-model-o4-mini") === 1 && app.count("id:persona-model-gpt-5.1") === 0);
  await app.press("id:persona-model-search-clear");
  await app.waitFor("id:persona-model-gpt-5.1");

  // 3. Clicking Devin (cold cloud engine) unfolds straight to quiet fallback hint — never skeleton, never blocks Create.
  await app.press("id:persona-engine-devin");
  await app.waitFor("id:persona-model-fallback");
  expect(app.count("id:persona-model-skeleton")).toBe(0);

  // 4. Clicking Antigravity (cold local engine) shows equal-height skeleton rows, then hydrates real rows via prewarm!
  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  await app.waitFor("id:persona-model-gemini-4-neon", { timeout: 3000 });
  expect(app.count("id:persona-model-skeleton")).toBe(0);

  // 5. Clicking Claude Code (≤8 cached models + speed modelConfig) shows clean list without search bar, prefilled with stored prefs.
  await app.press("id:persona-engine-claude");
  await app.waitFor("id:persona-model-list");
  expect(app.count("id:persona-model-search")).toBe(0);
  expect(app.count("id:persona-thinking-max")).toBe(1);
  expect(app.count("id:persona-config-speed-fast")).toBe(1);

  // Switching to Sonnet 4.6 (only supports low/medium/high) reconciles `max` down to a valid level (`medium`).
  await app.press("id:persona-model-claude-sonnet-4-6");
  await app.waitUntil(() => app.count("id:persona-thinking-max") === 0);
  expect(app.count("id:persona-thinking-high")).toBe(1);

  // Switching to Haiku (reasoning: false) hides the thinking control completely.
  await app.press("id:persona-model-claude-haiku-4-5");
  await app.waitUntil(() => app.count("id:persona-thinking-segmented") === 0);

  // Switch back to Sonnet 4.6, explicitly pick `High` + `Fast`, and create persona.
  await app.press("id:persona-model-claude-sonnet-4-6");
  await app.waitFor("id:persona-thinking-high");
  await app.press("id:persona-thinking-high");
  await app.press("id:persona-config-speed-fast");

  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");
  await app.clear("id:persona-name-input");
  await app.type("id:persona-name-input", "Sora");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitFor("text:Hey, I'm Sora.");

  // Verify personaSessionChoices stored Sora's exact choices WITHOUT polluting global agentSessionChoices["claude"]!
  const storedRaw = app.storage()["pipi.prefs.v1"];
  const stored = JSON.parse(storedRaw ?? "{}");
  expect(stored.personaSessionChoices?.sora?.agentId).toBe("claude");
  expect(stored.personaSessionChoices?.sora?.agents?.claude?.model).toEqual({
    provider: "claude-code",
    id: "claude-sonnet-4-6",
  });
  expect(stored.personaSessionChoices?.sora?.agents?.claude?.thinkingLevel).toBe("high");
  expect(stored.personaSessionChoices?.sora?.agents?.claude?.modelConfigs).toEqual({ speed: "fast" });
  expect(stored.agentSessionChoices?.claude).toEqual({
    model: { provider: "claude-code", id: "claude-opus-4-6" },
    thinkingLevel: "max",
    modelConfigs: { speed: "standard" },
  });
}, 120000);

test("the engine summary opens the shared panel even when only one engine is installed", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi"]),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  expect(app.count("id:persona-engine-island")).toBe(0);
  expect(app.count("id:persona-engine-row")).toBe(1);
  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-model-list");
  expect(app.count("id:persona-engine-single")).toBe(1);
  expect(app.count("id:persona-model-claude-sonnet-4-5")).toBe(1);
}, 120000);

test("empty personal agent welcome exposes the shared engine panel before the first message", async () => {
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const claudeModels = [
    {
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      api: "claude-code",
      provider: "claude-code",
      reasoning: true,
      input: ["text", "image"],
      cost: zeroCost,
      effortLevels: ["low", "medium", "high", "max"],
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      api: "claude-code",
      provider: "claude-code",
      reasoning: true,
      input: ["text", "image"],
      cost: zeroCost,
      effortLevels: ["low", "medium", "high"],
    },
  ];
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "claude"]),
    "harness.catalogs": JSON.stringify({
      claude: {
        models: claudeModels,
        thinkingLevels: ["off", "low", "medium", "high", "max"],
        modelConfigs: [
          {
            id: "speed",
            name: "Speed",
            type: "select",
            currentValue: "standard",
            options: [
              { value: "standard", name: "Standard" },
              { value: "fast", name: "Fast" },
            ],
          },
        ],
      },
    }),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitFor("id:persona-welcome-engine");
  expect(app.count("id:persona-header")).toBe(0);
  expect(app.count("id:persona-welcome-engine >> text:Pi · Claude Sonnet 4.5 · Medium")).toBe(1);

  // Same-engine model and thinking picks apply immediately while the panel stays open.
  await app.press("id:persona-welcome-engine");
  await app.waitFor(`id:${RUN_PANEL}`);
  expect(runValue(app, "engine")).toBe("Pi");
  expect(runValue(app, "model")).toBe("Claude Sonnet 4.5");
  expect(runValue(app, "thinking")).toBe("Medium");
  await app.press("id:persona-run-model-gpt-5.1");
  await app.waitUntil(() => app.count("id:persona-welcome-engine >> text:Pi · GPT-5.1 · Medium") === 1);
  expect(app.count(`id:${RUN_PANEL}`)).toBe(1);

  await app.press("id:persona-run-thinking-high");
  await app.waitUntil(() => app.count("id:persona-welcome-engine >> text:Pi · GPT-5.1 · High") === 1);
  await app.press("id:persona-run-thinking-off");
  await app.waitUntil(() => app.count("id:persona-welcome-engine >> text:Pi · GPT-5.1") === 1);

  // Browsing Claude is only a draft: the atomic commit happens from the bottom bar.
  await app.press("id:persona-run-engine-claude");
  await app.waitFor("id:persona-run-apply");
  await app.press("id:persona-run-model-claude-opus-4-6");
  await app.press("id:persona-run-thinking-medium");
  await app.press("id:persona-run-apply");
  await app.waitUntil(() => app.count("id:persona-welcome-engine >> text:Claude Code · Claude Opus 4.6 · Medium · Standard") === 1);
  expect(app.count("id:persona-header")).toBe(0);

  await app.press("id:persona-welcome-engine");
  await app.waitFor("id:persona-run-config-speed-fast");
  await app.press("id:persona-run-config-speed-fast");
  await app.waitUntil(() => app.count("id:persona-welcome-engine >> text:Claude Code · Claude Opus 4.6 · Medium · Fast") === 1);

  // Sending the first message hands identity to PersonaHeader with the chosen run config intact.
  await openPersonaConversation(app);
  await app.waitUntil(() => app.count("id:persona-welcome-engine") === 0);
  await openRuns(app);
  expect(runValue(app, "engine")).toBe("Claude Code");
  expect(runValue(app, "model")).toBe("Claude Opus 4.6");
  expect(pickedWeight(app, "id:persona-run-config-speed-fast >> text:Fast")).toBe(true);
  await closeRuns(app);
}, 120000);
