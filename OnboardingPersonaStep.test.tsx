import { expect, open, test } from "nsh/test";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";

// Onboarding Step 3's embedded persona form: the live `PersonaFormValue`
// stream, the optional workspace row, the focus reporting, Enter-to-submit,
// and `finishOnboardingPersona` persisting engine/model/thinking/modelConfigs
// + avatar — against an isolated persona preference scope.
//
//   nsh test OnboardingPersonaStep.test.tsx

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

const CATALOGS = {
  pi: {
    models: [
      mkModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
      mkModel("openai", "gpt-5.1", "GPT-5.1"),
      mkModel("deepseek", "deepseek-chat", "DeepSeek Chat", { reasoning: false }),
    ],
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
  },
  claude: {
    models: [
      mkModel("claude-code", "claude-opus-4-6", "Claude Opus 4.6", { effortLevels: ["low", "medium", "high", "max"] }),
      mkModel("claude-code", "claude-sonnet-4-6", "Claude Sonnet 4.6", { effortLevels: ["low", "medium", "high"] }),
      mkModel("claude-code", "claude-haiku-4-5", "Claude Haiku 4.5", { reasoning: false }),
    ],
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
};

const launch = (storage: Record<string, string> = {}, size: { width?: number; height?: number } = {}) =>
  open("./dev/PersonaStepStage.tsx", {
    width: size.width ?? 1180,
    height: size.height ?? 920,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage,
  });

const stored = (app: any, key: string) => {
  const raw = app.storage()[key];
  return raw ? JSON.parse(raw) : undefined;
};

test("the embedded dual-wing form reports the full selection and finishing persists it", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "claude", "devin"]),
    "harness.catalogs": JSON.stringify(CATALOGS),
    "harness.pickedImage": personaAvatarFixture.url,
    "harness.pickedFolder": "/tmp/pipi-step-workspace",
    "pipi.prefs.v1": JSON.stringify({
      agentSessionChoices: {
        claude: {
          model: { provider: "claude-code", id: "claude-opus-4-6" },
          thinkingLevel: "max",
          modelConfigs: { speed: "standard" },
        },
      },
    }),
  });
  await app.waitFor("id:onboarding-persona-step");
  await app.waitFor("id:onboarding-create-form");

  // Embedded mode: the dialog's chrome is gone, its own ids never appear.
  expect(app.count("id:persona-create-form")).toBe(0);
  expect(app.count("text:New Super Agent")).toBe(0);
  expect(app.count("id:onboarding-create-submit")).toBe(0);
  expect(app.count("id:onboarding-create-cancel")).toBe(0);

  // Defaults seed from the persona record fallbacks and the picked default engine.
  expect(await app.value("id:onboarding-name-input")).toBe("Pip");
  expect(app.count("id:onboarding-engine-island")).toBe(1);
  expect(app.count("id:onboarding-engine-claude")).toBe(1);
  expect(app.count("id:onboarding-workspace-row")).toBe(1);
  expect(app.texts()).toContain("Workspace folder");

  // Identity: name, preset description, coat, avatar image.
  await app.clear("id:onboarding-name-input");
  await app.type("id:onboarding-name-input", "Nova");
  // Text-field focus reports through onInputFocusChange.
  expect(app.storage()["stage.focused"]).toBe("1");
  expect(app.count("id:onboarding-preset-coding")).toBe(0);
  await app.type("id:onboarding-description-input", "A pragmatic pair programmer who knows my projects.");
  expect(await app.value("id:onboarding-description-input")).toBe(
    "A pragmatic pair programmer who knows my projects.",
  );
  await app.press("id:onboarding-create-coat-shiba");
  await app.press("id:onboarding-create-upload-image");

  // Engine island unfolds the right wing; model + thinking + config select.
  await app.press("id:onboarding-engine-claude");
  await app.waitFor("id:onboarding-engine-wing");
  await app.waitFor("id:onboarding-model-claude-sonnet-4-6");
  // The stored coding-session pick preselects Opus 4.6; switching converges max→medium.
  await app.press("id:onboarding-model-claude-sonnet-4-6");
  await app.waitFor("id:onboarding-thinking-segmented");
  await app.press("id:onboarding-thinking-high");
  await app.press("id:onboarding-config-speed-fast");

  // The live value carries the whole submit-ready selection.
  await app.waitUntil(() => {
    const v = stored(app, "stage.value");
    return (
      v?.name === "Nova" &&
      v?.agentId === "claude" &&
      v?.model?.id === "claude-sonnet-4-6" &&
      v?.model?.provider === "claude-code" &&
      v?.thinkingLevel === "high" &&
      v?.modelConfigs?.speed === "fast" &&
      v?.coat === "shiba" &&
      v?.image === personaAvatarFixture.url &&
      v?.description === "A pragmatic pair programmer who knows my projects."
    );
  });

  // The optional workspace row: pick shows the basename chip, clear removes it.
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("text:pipi-step-workspace");
  expect(app.storage()["stage.folder"]).toBe("/tmp/pipi-step-workspace");
  await app.press("id:onboarding-workspace-clear");
  await app.waitUntil(() => app.count("text:pipi-step-workspace") === 0);
  expect(app.storage()["stage.folder"]).toBe("");
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("text:pipi-step-workspace");

  // Enter inside a field emits the same complete value through onSubmit.
  await app.submit("id:onboarding-name-input");
  await app.waitUntil(() => Boolean(app.storage()["stage.submitted"]));
  const submitted = stored(app, "stage.submitted");
  expect(submitted.name).toBe("Nova");
  expect(submitted.agentId).toBe("claude");
  expect(submitted.model?.id).toBe("claude-sonnet-4-6");

  // Finish: the persona session starts and every pick lands in its own scope.
  await app.press("id:stage-finish");
  await app.waitUntil(() => app.texts().some((t: string) => t.startsWith("started:s_fake_")), { timeout: 10_000 });
  await app.waitUntil(() => stored(app, "pipi.prefs.v1")?.personaSessionChoices?.default?.agents?.claude?.model?.id === "claude-sonnet-4-6");
  const prefs = stored(app, "pipi.prefs.v1");
  expect(prefs.personaSessionChoices?.default?.agentId).toBe("claude");
  expect(prefs.personaSessionChoices?.default?.agents?.claude?.model).toEqual({
    provider: "claude-code",
    id: "claude-sonnet-4-6",
  });
  expect(prefs.personaSessionChoices?.default?.agents?.claude?.thinkingLevel).toBe("high");
  expect(prefs.personaSessionChoices?.default?.agents?.claude?.modelConfigs).toEqual({ speed: "fast" });
  expect(prefs.personalAgentId).toBe("claude");
  expect(prefs.pipCoat).toBe("shiba");
  // The coding-session's own picks are never rewritten by the persona's.
  expect(prefs.agentSessionChoices?.claude).toEqual({
    model: { provider: "claude-code", id: "claude-opus-4-6" },
    thinkingLevel: "max",
    modelConfigs: { speed: "standard" },
  });

  const personas = stored(app, "stage.personas");
  const nova = personas?.find((p: { personaId?: string }) => (p.personaId ?? "default") === "default");
  expect(nova?.title).toBe("Nova");
  expect(nova?.coat).toBe("shiba");
  expect(nova?.avatar).toBe(personaAvatarFixture.url);
}, 120000);

test("a narrow window keeps the inspector in the single-wing vertical reveal", async () => {
  const app = await launch(
    {
      "harness.agents": JSON.stringify(["pi", "claude"]),
      "harness.catalogs": JSON.stringify(CATALOGS),
    },
    { width: 700 },
  );
  await app.waitFor("id:onboarding-persona-step");
  await app.waitFor("id:onboarding-create-form");
  await app.press("id:onboarding-engine-claude");
  await app.waitFor("id:onboarding-model-claude-sonnet-4-6");
  expect(app.count("id:onboarding-engine-wing")).toBe(0);
}, 120000);

test("a persona the daemon already holds is adopted and synced, never restarted", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "claude"]),
    "harness.catalogs": JSON.stringify(CATALOGS),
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
    ]),
  });
  await app.waitFor("id:onboarding-persona-step");

  // The existing persona record seeds name/coat/engine.
  expect(await app.value("id:onboarding-name-input")).toBe("Pip");
  await app.waitUntil(() => {
    const personas = stored(app, "stage.personas");
    return personas?.some((p: { id: string }) => p.id === "s_pip");
  });

  // A claude pick on the form, then finish: the held session is adopted.
  await app.press("id:onboarding-engine-claude");
  await app.waitFor("id:onboarding-engine-wing");
  await app.waitFor("id:onboarding-model-claude-sonnet-4-6");
  await app.press("id:onboarding-model-claude-sonnet-4-6");
  await app.clear("id:onboarding-name-input");
  await app.type("id:onboarding-name-input", "Nova");
  await app.press("id:stage-finish");
  await app.waitUntil(() => app.texts().some((t: string) => t === "started:s_pip"), { timeout: 10_000 });
  await app.waitUntil(() => stored(app, "pipi.prefs.v1")?.personaSessionChoices?.default?.agents?.claude?.model?.id === "claude-sonnet-4-6");

  const prefs = stored(app, "pipi.prefs.v1");
  // The held session's engine is the daemon's truth; the picked engine's own
  // model choice still lands in the persona's per-engine scope.
  expect(prefs.personaSessionChoices?.default?.agentId).toBe("pi");
  expect(prefs.personaSessionChoices?.default?.agents?.claude?.model?.id).toBe("claude-sonnet-4-6");

  // Adopted, with the guide's name synced onto it — same session id, no restart.
  await app.waitUntil(() => {
    const personas = stored(app, "stage.personas");
    const pip = personas?.find((p: { id: string }) => p.id === "s_pip");
    return pip?.title === "Nova";
  });
}, 120000);
