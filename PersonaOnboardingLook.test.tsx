import { expect, open, test } from "nsh/test";

// macOS visual acceptance for the persona onboarding surfaces:
//
//   nsh test PersonaOnboardingLook.test.tsx --target macos

type Scheme = "light" | "dark";

const now = Date.now();
const personaSeed = (id: string, personaId: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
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
  createdAt: now - 80_000,
  lastActive: now - 10_000,
  ...extra,
});

const launch = (colorScheme: Scheme, storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme }),
      ...storage,
    },
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`distinct fallback coats in the sidebar and a custom persona welcome ${colorScheme}`, async () => {
    const app = await launch(colorScheme, {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("s_pip", "default", "Pip"),
        personaSeed("s_nova", "nova", "Nova", { description: "A careful researcher." }),
        personaSeed("s_orbit", "orbit", "Orbit"),
      ]),
    });
    await app.waitFor("id:sidebar-persona-nova");
    expect(app.count("id:sidebar-pip")).toBe(1);
    expect(app.count("id:sidebar-persona-orbit")).toBe(1);

    await app.press("id:sidebar-persona-nova");
    await app.waitFor("text:Hey, I'm Nova.");
    await app.waitFor("id:persona-welcome-avatar");
    expect(app.count("id:persona-header")).toBe(0);
    expect(app.texts()).toContain("A careful researcher.");
    await app.screenshot(`.nsh/shots/persona-sidebar-welcome-${colorScheme}.png`);
  }, 120000);

  test(`single-page personal agent creation panel ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await app.waitFor("id:sidebar-persona-add");
    await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
  await app.press("id:preset-create-custom");
  await app.waitFor("id:persona-create-form");
    await app.type("id:persona-name-input", "Nova");
    await app.press("id:persona-preset-research");
    await app.screenshot(`.nsh/shots/persona-create-panel-${colorScheme}.png`);
    expect(app.count("id:persona-create-avatar-preview")).toBe(1);
    expect(app.count("id:persona-create-coat-picker")).toBe(1);
  }, 120000);

  test(`avatar coat and image picker popover ${colorScheme}`, async () => {
    const app = await launch(colorScheme, {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("s_pip", "default", "Pip"),
        personaSeed("s_nova", "nova", "Nova", { coat: "shiba", description: "A careful researcher." }),
      ]),
    });
    await app.waitFor("id:sidebar-persona-nova");
    await app.press("id:sidebar-persona-nova");
    await app.waitFor("id:persona-welcome-engine");
    expect(app.count("id:persona-starter-capsules")).toBe(0);
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
    await app.waitFor("id:persona-header-capsule");
    await app.press("id:persona-header-capsule");
    await app.waitFor("id:persona-drawer-settings");
    await app.press("id:persona-drawer-settings");
    await app.waitFor("id:persona-avatar-picker");
    await app.screenshot(`.nsh/shots/persona-avatar-popover-${colorScheme}.png`);
    expect(app.count("id:persona-coat-shiba")).toBe(1);
    expect(app.count("id:persona-avatar-choose-image")).toBe(1);
  }, 120000);
}
