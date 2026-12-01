import { expect, open, test } from "nsh/test";

// macOS visual acceptance for numeric unread badges on personal-agent rows:
// single-digit/multi-digit capsules, their trailing-axis alignment and hover action swap, light/dark contrast.
//
//   nsh test PersonaUnreadLook.test.tsx --target macos

type Scheme = "light" | "dark";

const now = Date.now();
const personaSeed = (id: string, personaId: string, title: string, unreadCount: number) => ({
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
  unread: unreadCount > 0,
  unreadCount,
  loaded: true,
  depth: 0,
  createdAt: now - 80_000,
  lastActive: now - 1_000,
});

const launch = (colorScheme: Scheme, sessions: unknown[]) =>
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
      "harness.daemonSessions": JSON.stringify(sessions),
    },
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`numeric unread capsules on multiple personal agents ${colorScheme}`, async () => {
    const app = await launch(colorScheme, [
      personaSeed("s_pip", "default", "Pip", 1),
      personaSeed("s_researcher", "researcher", "Researcher", 12),
      personaSeed("s_writer", "writer", "Writer", 120),
    ]);
    await app.waitFor("id:sidebar-pip-unread >> text:1");
    await app.waitFor("id:sidebar-persona-researcher-unread >> text:12");
    await app.waitFor("id:sidebar-persona-writer-unread >> text:99+");
    expect(app.count("label:120 unread messages")).toBe(1);
    await app.screenshot(`.nsh/shots/persona-unread-multi-${colorScheme}.png`);
  }, 120000);

  test(`single personal agent unread capsule holds the trailing axis through the action swap ${colorScheme}`, async () => {
    const app = await launch(colorScheme, [personaSeed("s_pip", "default", "Pip", 12)]);
    await app.waitFor("id:sidebar-pip-unread >> text:12");
    const badge = app.layout("id:sidebar-pip-unread")!;
    const plus = app.layout("id:sidebar-persona-add")!;
    const axis = plus.x + plus.width;
    expect(Math.abs(badge.x + badge.width - axis)).toBeLessThanOrEqual(1);
    await app.screenshot(`.nsh/shots/persona-unread-axis-${colorScheme}.png`);

    await app.hover("id:sidebar-pip");
    await app.wait(220);
    const actions = app.layout("id:sidebar-pip-actions")!;
    expect(Math.abs(actions.x + actions.width - axis)).toBeLessThanOrEqual(1);
    expect(app.viewStyle("id:sidebar-pip-unread")?.effectiveOpacity).toBe(0);
    expect(app.viewStyle("id:sidebar-pip-actions")?.effectiveOpacity).toBe(1);
    await app.screenshot(`.nsh/shots/persona-unread-hover-${colorScheme}.png`);
  }, 120000);
}
