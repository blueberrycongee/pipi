import { expect, open, test } from "nsh/test";

// Wave 1 command-hub coverage: direct Super Agents, quiet shortcut hints,
// ⌘↵ split opening, and the zero-dead-end natural-language fallback.
//
//   nsh test Wave1Palette.test.tsx

const launch = () =>
  open("./Harness.tsx", {
    width: 1180,
    height: 820,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });

test("the palette is a command hub with Super Agents, missing commands, and quiet hints", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  const texts = app.texts();
  for (const expected of [
    "Super Agents",
    "Pip",
    "New Super Agent",
    "Open Automations",
    "↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close",
  ]) {
    expect(texts).toContain(expected);
  }
});

test("a non-command query always offers Ask Pip and a new-session intent", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "tighten the release notes");
  await app.waitFor('text:Ask Pip: "tighten the release notes"');
  const texts = app.texts();
  expect(texts).toContain('Ask Pip: "tighten the release notes"');
  expect(texts.some((text) => text === 'New session in current workspace: "tighten the release notes"' || text === 'New session: "tighten the release notes"')).toBe(true);
  expect(texts).toContain("Intent");
});

test("⌘↵ opens the highlighted Super Agent directly in the split pane", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Pip");
  await app.waitFor("text:Super Agents");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:split-pane");
  expect(await app.count("id:split-pane")).toBe(1);
});


test("⌘K regular-open dedupes a group already shown in the split pane", async () => {
  const created = Date.now();
  const persona = (personaId: string, title: string) => ({
    id: `s_${personaId}`,
    title,
    titleLocked: true,
    persona: true,
    personaId,
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: created,
    lastActive: created,
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 820,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([
        {
          id: "g_research",
          name: "Research Crew",
          memberPersonaIds: ["default", "researcher"],
          defaultPersonaId: "default",
          createdAt: created,
          updatedAt: created,
          unreadCount: 0,
          messages: [],
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Research Crew");
  await app.waitFor("text:Research Crew");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:split-pane >> id:group-chat");
  expect(app.count("id:group-chat")).toBe(1);

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Research Crew");
  await app.waitFor("text:Research Crew");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);
  expect(app.count("id:split-pane")).toBe(1);
  expect(app.count("id:group-chat")).toBe(1);
});
