// Screenshots of every state, for design review, from the scripted Pi:
//
//   mkdir -p .nsh/shots && nsh test Shots.test.tsx --target macos
//
// Only a real platform draws the app; headless runs still exercise every state.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

type Scheme = "dark" | "light";
const launch = (scenario: string, colorScheme: Scheme = "dark") =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", colorScheme, storage: { "harness.scenario": scenario } });

let drawn = true;
async function shot(app: App, name: string) {
  if (!drawn) return;
  await app.wait(500);
  try {
    await app.screenshot(`.nsh/shots/${name}.png`);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    drawn = false;
  }
}

test("states", async () => {
  for (const scheme of ["dark", "light"] as Scheme[]) {
    let app = await launch("welcome", scheme);
    await app.waitFor("text:What are we building?");
    await shot(app, `welcome-${scheme}`);
    await app.press("text:Claude Sonnet 4.5");
    await shot(app, `models-${scheme}`);
    await app.keyboard.press("escape");
    await app.paste("label:Message", { files: ["icon.png", "icon.png"] });
    await app.waitFor("label:Attachments");
    await shot(app, `attachments-${scheme}`);

    app = await launch("multi", scheme);
    await app.waitFor("text:What are we building?");
    await shot(app, `multi-workspaces-${scheme}`);

    app = await launch("history", scheme);
    await app.waitFor("text:Here is the plan.");
    await app.press("text:Finished in under 1 second");
    await app.press("text:Ran ls, Read package.json");
    await app.waitFor("text:ls -la");
    await app.press("text:ls -la");
    await shot(app, `history-${scheme}`);
    await app.press("label:Settings");
    await shot(app, `settings-general-${scheme}`);
    for (const section of ["agents", "usage", "shortcuts", "about"]) {
      await app.press(`id:settings-nav-${section}`);
      await shot(app, `settings-${section}-${scheme}`);
    }
    // An agent's own page opens from its row in Agents.
    await app.press("id:settings-nav-agents");
    await app.press("text:Providers");
    await app.waitFor("text:Anthropic");
    await shot(app, `settings-providers-${scheme}`);

    app = await launch("connect", scheme);
    await app.waitFor("text:Connect a model to begin");
    await shot(app, `connect-${scheme}`);

    app = await launch("failed", scheme);
    await app.waitFor("text:Pi could not start");
    await shot(app, `failed-${scheme}`);

    app = await launch("slow", scheme);
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "make a plan");
    await app.submit("label:Message");
    await app.wait(2600);
    await shot(app, `running-${scheme}`);
    await app.type("label:Message", "also update the readme");
    await app.keyboard.press("mod+enter");
    await app.wait(400);
    await shot(app, `queued-${scheme}`);
  }
}, 120000);

test("usage rhythm", async () => {
  let app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme: "light",
    storage: { "harness.scenario": "welcome", "harness.settings": "usage" },
  });
  await app.waitFor("text:By agent");
  await app.press("text:Today");
  await app.waitFor("text:Today by hour");
  await app.hover("id:usage-hour-10");
  await app.wait(800);
  await app.waitFor("text:10:00–11:00 · 3 sessions · 160k tokens · $0.55");
  await shot(app, "usage-today-light");

  app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-CN",
    colorScheme: "dark",
    storage: { "harness.scenario": "welcome", "harness.settings": "usage" },
  });
  await app.waitFor("text:按智能体");
  await app.press("text:30 天");
  await app.waitFor("text:本月 27");
  await shot(app, "usage-d30-dark");

  app = await open("./Harness.tsx", {
    width: 680,
    height: 900,
    platform: "macos",
    locale: "de-DE",
    colorScheme: "light",
    storage: { "harness.scenario": "welcome", "harness.settings": "usage" },
  });
  await app.setViewport(680, 900);
  await app.waitFor("id:usage-stat-sessions");
  await app.press("text:Heute");
  await app.waitFor("text:Heute nach Stunde");
  await shot(app, "usage-narrow-de");
}, 60000);
