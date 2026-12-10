// The sidebar's running marks side by side: each owning personal agent's own
// coat or image for persona-driven work, the neutral dot-matrix loader for
// user-started work.
//
//   nsh test SidebarRunningLook.test.tsx --target macos   # writes .nsh/shots/sidebar-running-*.png
import { expect, open, test } from "nsh/test";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";
import { decodeLumGrid, pixelDiff } from "./dev/frames";

type Scheme = "dark" | "light";

const daemonSessions = () => {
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
  const persona = (id: string, personaId: string, title: string, extra: Record<string, unknown>) => ({
    ...base,
    id,
    persona: true,
    personaId,
    title,
    titleLocked: true,
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    status: "idle",
    depth: 0,
    ...extra,
  });
  const work = (id: string, title: string, parentId: string, file: string | undefined, depth: number) => ({
    ...base,
    id,
    title,
    file,
    parentId,
    initiator: parentId,
    upstreamInitiator: parentId,
    status: "working",
    depth,
  });
  return JSON.stringify([
    persona("s_ginger", "ginger", "Ginger", { coat: "ginger", status: "working", unread: true, unreadCount: 2 }),
    persona("s_cow", "cow", "Cow", { coat: "cow" }),
    persona("s_nebula", "nebula", "Nebula", { coat: "shiba", avatar: personaAvatarFixture.url }),
    work("s_ginger_work", "Refactor the transcript reducer", "s_ginger", "/sessions/two.jsonl", 1),
    work("s_ginger_grandchild", "Nested persona repair", "s_ginger_work", undefined, 2),
    work("s_cow_work", "Why does the build fail on Linux?", "s_cow", "/sessions/three.jsonl", 1),
    work("s_nebula_work", "Release notes for 0.1", "s_nebula", "/sessions/four.jsonl", 1),
    {
      ...base,
      id: "s_user_work",
      title: "Look around and tell me what this project is",
      file: "/sessions/one.jsonl",
      initiator: "user",
      upstreamInitiator: "user",
      status: "working",
      depth: 0,
    },
  ]);
};

test("persona and user running marks in the sidebar", async () => {
  for (const colorScheme of ["light", "dark"] as Scheme[]) {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 900,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      storage: {
        "harness.scenario": "multi",
        "harness.daemonSessions": daemonSessions(),
      },
    });
    await app.waitFor("text:What are we building?");
    await app.wait(420);
    const first = decodeLumGrid(await app.screenshot(), 2);
    await app.wait(180);
    const second = decodeLumGrid(await app.screenshot(), 2);
    const regionDiff = (selector: string) => {
      const box = app.layout(selector)!;
      return pixelDiff(
        first,
        second,
        Math.floor(box.x),
        Math.ceil(box.x + box.width),
        Math.floor(box.y),
        Math.ceil(box.y + box.height),
        12,
      );
    };
    expect(regionDiff("id:sidebar-workspaces >> id:sidebar-running-spinner")).toBeGreaterThan(0);
    // All sidebar running persona marks — mascot coats and custom images alike — stay still (no vertical bob).
    expect(regionDiff("id:sidebar-workspaces >> id:sidebar-running-persona-ginger")).toBe(0);
    expect(regionDiff("id:sidebar-workspaces >> id:sidebar-running-persona-cow")).toBe(0);
    expect(regionDiff("id:sidebar-workspaces >> id:sidebar-running-persona-nebula")).toBe(0);
    expect(app.count("id:sidebar-workspaces >> id:sidebar-running-persona-ginger")).toBeGreaterThan(0);
    expect(app.count("id:sidebar-workspaces >> id:sidebar-running-persona-cow")).toBeGreaterThan(0);
    expect(app.count("id:sidebar-workspaces >> id:sidebar-running-persona-nebula >> label:Super Agent avatar")).toBeGreaterThan(0);
    await app.screenshot(`.nsh/shots/sidebar-running-${colorScheme}.png`);
  }
}, 60000);
