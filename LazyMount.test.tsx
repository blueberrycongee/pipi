import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// A `LazyMount` child is built on its first open with `open` already true. The
// layer it wraps must enter from the hidden pose as every later open does —
// mounting settled made the first ⌘K, ⌘, and ⌘⇧O a cut, and only the second
// open a glide.

const layers = (app: App) =>
  JSON.parse(app.storage()["harness.floatingLayers"] ?? "{}") as { mounts: number; entrances: number };

test("a lazy overlay is built on its first open and enters from the hidden pose", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("text:What are we building?");
  await app.wait(150);

  // Nothing of the palette exists before it is asked for, so nothing has
  // entered on the app's behalf either.
  const boot = layers(app);
  expect(app.count("label:Commands")).toBe(0);
  expect(boot.mounts).toBeGreaterThan(0);
  expect(boot.entrances).toBe(0);

  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.waitUntil(() => layers(app).entrances === 1);
  // One layer more than at boot — the palette's — and it is the one entering.
  expect(layers(app).mounts).toBe(boot.mounts + 1);

  // Closed and opened again it is the same layer: it glides on its own, with
  // no second mount and no second entrance-on-mount.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.wait(260);
  expect(layers(app)).toEqual({ mounts: boot.mounts + 1, entrances: 1 });

  // The other two first opens the fix is about: Settings and the compare sheet.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
  await app.keyboard.press("mod+,");
  await app.waitFor("text:Appearance");
  await app.waitUntil(() => layers(app).entrances === 2);
  expect(layers(app).mounts).toBe(boot.mounts + 2);
});

test("under reduced motion a lazy overlay arrives settled, with no entrance to play", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
  });
  await app.waitFor("text:What are we building?");
  await app.wait(150);
  const boot = layers(app);
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.wait(220);
  // It is built (the first open still costs nothing before it) and it is not
  // an entrance: only the pose it was asked for.
  expect(layers(app)).toEqual({ mounts: boot.mounts + 1, entrances: boot.entrances });
});

// The Super Agent's drawer is a `LazyMount` child too: its first open enters
// as every later one does, and it is built once.
const drawer = (app: App) =>
  JSON.parse(app.storage()["harness.personaDrawer"] ?? "{}") as { mounts?: number; entrances?: number };

const withPip = (reducedMotion: boolean) => {
  const now = Date.now();
  const pip = {
    id: "s_pip", title: "Pip", titleLocked: true, persona: true, personaId: "default", cwd: "/Users/pip/.pipi/persona",
    agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
    depth: 0, createdAt: now - 90_000, lastActive: now - 90_000,
  };
  return open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion,
    storage: { "harness.scenario": "welcome", "pipi.prefs.v1": "{}", "harness.daemonSessions": JSON.stringify([pip]) },
  });
};

test("the Super Agent drawer is built on its first open and enters; reopened, it is the same drawer", async () => {
  const app = await withPip(false);
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.wait(150);
  expect(app.count("id:persona-info-drawer")).toBe(0);
  expect(drawer(app).mounts ?? 0).toBe(0);

  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  await app.waitUntil(() => drawer(app).entrances === 1);
  expect(drawer(app)).toEqual({ mounts: 1, entrances: 1 });

  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  await app.waitUntil(() => drawer(app).entrances === 2);
  expect(drawer(app).mounts).toBe(1);
});

test("under reduced motion the Super Agent drawer arrives settled on its first open", async () => {
  const app = await withPip(true);
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  await app.wait(220);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  expect(drawer(app)).toEqual({ mounts: 1, entrances: 0 });
});
