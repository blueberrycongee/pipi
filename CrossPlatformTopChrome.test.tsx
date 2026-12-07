import { afterAll, expect, open, test, type App, type ViewLayout } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

// Cross-platform top-chrome geometry: headless desktops report no native caption
// geometry of their own, so `harness.titleBarArea` supplies the Windows/Linux
// shapes a real window manager reports.
//
//   nsh test CrossPlatformTopChrome.test.tsx

type Os = "windows" | "linux";
type Area = { left: number; right: number; height: number };

const WINDOWS_RIGHT: Area = { left: 0, right: 138, height: 44 };
const LINUX_RIGHT: Area = { left: 0, right: 110, height: 58 };
const LINUX_LEFT: Area = { left: 90, right: 0, height: 58 };
const LINUX_SSD: Area = { left: 0, right: 0, height: 0 };

afterAll(removeTempDirs);

const LONG_TITLE = "A very long Windows session title that must be truncated before captions";
const LONG_PERSONA = "A very long persona name for collision checks";

const now = Date.now();
const longSession = {
  path: "/sessions/long.jsonl",
  id: "long",
  name: LONG_TITLE,
  firstMessage: "",
  messageCount: 3,
  created: now - 5_000,
  modified: now - 1_000,
};

const personaSession = (personaId: string, title: string) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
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
  createdAt: now - 5_000,
  lastActive: now - 1_000,
});

async function launch(options: {
  os: Os;
  area: Area;
  width?: number;
  height?: number;
  storage?: Record<string, string>;
  waitForWelcome?: boolean;
}): Promise<App> {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: options.os,
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": "{}",
      "harness.titleBarArea": JSON.stringify(options.area),
      ...options.storage,
    },
  });
  if (options.waitForWelcome !== false) {
    await app.waitFor("text:What are we building?");
    await app.wait(120);
  }
  return app;
}

const box = (app: App, selector: string): ViewLayout => {
  const layout = app.layout(selector);
  expect(layout).not.toBeNull();
  return layout!;
};

const maybeBoxes = (app: App, selectors: string[]) =>
  selectors.map((selector) => app.layout(selector)).filter((layout): layout is ViewLayout => Boolean(layout));

const intersects = (a: ViewLayout, b: ViewLayout) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

const captionBox = (windowWidth: number, area: Area): ViewLayout => ({
  x: area.left ? 0 : windowWidth - area.right,
  y: 0,
  width: area.left || area.right,
  height: area.height,
  hidden: false,
  clipped: false,
});

function expectNoChromeCollisions(
  app: App,
  windowWidth: number,
  area: Area,
  centerSelector: string,
  leftSelectors: string[],
  rightSelectors: string[],
) {
  const center = box(app, centerSelector);
  const left = maybeBoxes(app, leftSelectors);
  const right = maybeBoxes(app, rightSelectors);
  const chrome = [center, ...left, ...right];
  for (let i = 0; i < chrome.length; i++) {
    for (let j = i + 1; j < chrome.length; j++) {
      expect(intersects(chrome[i], chrome[j])).toBe(false);
    }
  }
  const captions = captionBox(windowWidth, area);
  if (captions.width && captions.height) {
    for (const item of chrome) expect(intersects(item, captions)).toBe(false);
    if (area.right) {
      for (const item of right) expect(item.x + item.width).toBeLessThanOrEqual(windowWidth - area.right - 12 + 1);
    }
    if (area.left) {
      for (const item of left) expect(item.x).toBeGreaterThanOrEqual(area.left + 12 - 1);
    }
  }
}

async function openLongSessionWithHiddenSidebar(app: App) {
  await app.waitFor(`id:sidebar-recents >> text:${LONG_TITLE}`);
  await app.press(`id:sidebar-recents >> text:${LONG_TITLE}`);
  await app.waitFor("id:session-pill");
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:top-chrome-sidebar");
}

test("single-pane coding pills stay inside the safe span for Windows, Linux CSD right/left, and Linux SSD", async () => {
  const cases: Array<{ name: string; os: Os; area: Area; width: number; height: number; centered?: boolean }> = [
    { name: "Windows 1180×780", os: "windows", area: WINDOWS_RIGHT, width: 1180, height: 780, centered: true },
    { name: "Windows 760×780", os: "windows", area: WINDOWS_RIGHT, width: 760, height: 780 },
    { name: "Windows 680×700", os: "windows", area: WINDOWS_RIGHT, width: 680, height: 700 },
    { name: "Linux CSD right 1180×780", os: "linux", area: LINUX_RIGHT, width: 1180, height: 780, centered: true },
    { name: "Linux CSD right 760×780", os: "linux", area: LINUX_RIGHT, width: 760, height: 780 },
    { name: "Linux CSD right 680×700", os: "linux", area: LINUX_RIGHT, width: 680, height: 700 },
    { name: "Linux CSD left 760×780", os: "linux", area: LINUX_LEFT, width: 760, height: 780 },
    { name: "Linux CSD left 680×700", os: "linux", area: LINUX_LEFT, width: 680, height: 700 },
    { name: "Linux SSD 680×700", os: "linux", area: LINUX_SSD, width: 680, height: 700 },
  ];

  for (const item of cases) {
    const app = await launch({
      os: item.os,
      area: item.area,
      width: item.width,
      height: item.height,
      storage: { "harness.sessions": JSON.stringify([longSession]) },
    });
    await openLongSessionWithHiddenSidebar(app);
    if (item.width !== 1180 || item.height !== 780) {
      await app.setViewport(item.width, item.height);
      await app.wait(150);
    }

    expectNoChromeCollisions(
      app,
      item.width,
      item.area,
      "id:session-pill",
      ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
      ["id:top-chrome-split", "id:top-chrome-more"],
    );

    const strip = box(app, "id:top-chrome-strip");
    const pill = box(app, "id:session-pill");
    expect(pill.width).toBeLessThanOrEqual(360);
    expect(Math.abs(pill.y + pill.height / 2 - 29)).toBeLessThanOrEqual(1);
    if (item.centered) {
      expect(Math.abs(strip.x + strip.width / 2 - (pill.x + pill.width / 2))).toBeLessThanOrEqual(1);
    }
  }
}, 90000);

test("Ubuntu left controls and a back-parent pill bound the center slot", async () => {
  const parent = personaSession("default", "Pip");
  const child = {
    id: "s_parented_work",
    title: LONG_TITLE,
    titleLocked: true,
    file: "/sessions/long.jsonl",
    parentId: parent.id,
    initiator: parent.id,
    upstreamInitiator: parent.id,
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 1,
    createdAt: now - 4_000,
    lastActive: now - 500,
  };

  for (const width of [760, 680]) {
    const app = await launch({
      os: "linux",
      area: LINUX_LEFT,
      width,
      height: width === 680 ? 700 : 780,
      storage: {
        "harness.sessions": JSON.stringify([longSession]),
        "harness.daemonSessions": JSON.stringify([parent, child]),
      },
    });
    await openLongSessionWithHiddenSidebar(app);
    await app.waitFor("id:top-chrome-back-parent");
    if (width !== 1180) {
      await app.setViewport(width, width === 680 ? 700 : 780);
      await app.wait(180);
    }

    expectNoChromeCollisions(
      app,
      width,
      LINUX_LEFT,
      "id:session-pill",
      ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
      ["id:top-chrome-split", "id:top-chrome-more"],
    );
    const back = box(app, "id:top-chrome-back-parent");
    const pill = box(app, "id:session-pill");
    expect(back.x).toBeGreaterThanOrEqual(LINUX_LEFT.left + 12 - 1);
    expect(pill.x).toBeGreaterThanOrEqual(back.x + back.width + 8 - 1);
  }
}, 60000);

test("50/50 split panes clamp both pills on Windows and Linux, including compact widths and swapped sides", async () => {
  const cases: Array<{ name: string; os: Os; area: Area; width: number; height: number }> = [
    { name: "Windows 1180×780", os: "windows", area: WINDOWS_RIGHT, width: 1180, height: 780 },
    { name: "Linux CSD right 1180×780", os: "linux", area: LINUX_RIGHT, width: 1180, height: 780 },
    { name: "Linux CSD left 1180×780", os: "linux", area: LINUX_LEFT, width: 1180, height: 780 },
    { name: "Windows 680×700", os: "windows", area: WINDOWS_RIGHT, width: 680, height: 700 },
    { name: "Linux CSD right 680×700", os: "linux", area: LINUX_RIGHT, width: 680, height: 700 },
  ];

  for (const item of cases) {
    const app = await launch({ os: item.os, area: item.area, width: item.width, height: item.height });
    if (item.width !== 1180 || item.height !== 780) {
      await app.setViewport(item.width, item.height);
      await app.wait(140);
    }
    await app.keyboard.press("mod+\\");
    await app.waitFor("id:split-pane");
    await app.waitFor("id:split-session-pill");
    await app.wait(180);

    for (const phase of ["right", "left"] as const) {
      expectNoChromeCollisions(
        app,
        item.width,
        item.area,
        "id:session-pill",
        ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
        ["id:top-chrome-split", "id:top-chrome-more"],
      );
      expectNoChromeCollisions(
        app,
        item.width,
        item.area,
        "id:split-session-pill",
        [],
        ["id:split-chrome-controls"],
      );
      const capsule = box(app, "id:split-chrome-controls");
      expect(capsule.width).toBeLessThanOrEqual(89);
      expect(box(app, "id:split-swap").width).toBe(24);
      expect(box(app, "id:split-promote").width).toBe(24);
      expect(box(app, "id:split-close").width).toBe(24);
      if (phase === "right") {
        await app.press("id:split-swap");
        await app.wait(180);
      }
    }
  }
}, 90000);

test("PersonaHeader stays centered when clear and shifts into the same safe span when narrow", async () => {
  const cases: Array<{ name: string; os: Os; area: Area; width: number; centered?: boolean }> = [
    { name: "Windows 760×780", os: "windows", area: WINDOWS_RIGHT, width: 760, centered: true },
    { name: "Windows 680×700", os: "windows", area: WINDOWS_RIGHT, width: 680 },
    { name: "Linux CSD right 680×700", os: "linux", area: LINUX_RIGHT, width: 680 },
    { name: "Linux CSD left 680×700", os: "linux", area: LINUX_LEFT, width: 680 },
  ];

  for (const item of cases) {
    const persona = personaSession("longpersona", LONG_PERSONA);
    const app = await launch({
      os: item.os,
      area: item.area,
      storage: { "harness.daemonSessions": JSON.stringify([persona]) },
    });
    await app.press("id:sidebar-persona-longpersona");
    await app.waitFor("id:composer-input");
    if (app.count("id:persona-welcome-engine")) {
      await app.type("id:composer-input", "Hello");
      await app.submit("id:composer-input");
    }
    await app.waitFor("id:persona-header-hitarea", { timeout: 10_000 });
    await app.keyboard.press("mod+shift+b");
    await app.waitFor("id:top-chrome-sidebar");
    await app.setViewport(item.width, item.width === 680 ? 700 : 780);
    await app.wait(220);

    expectNoChromeCollisions(
      app,
      item.width,
      item.area,
      "id:persona-header-hitarea",
      ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
      ["id:top-chrome-split", "id:top-chrome-persona-panel"],
    );
    const strip = box(app, "id:top-chrome-strip");
    const header = box(app, "id:persona-header-hitarea");
    expect(header.width).toBeLessThanOrEqual(240);
    if (item.centered) {
      expect(Math.abs(strip.x + strip.width / 2 - (header.x + header.width / 2))).toBeLessThanOrEqual(1);
    } else {
      const splitButton = box(app, "id:top-chrome-split");
      expect(header.x + header.width).toBeLessThanOrEqual(splitButton.x - 7);
    }
  }
}, 90000);

test("a docked PersonaInfoDrawer owns the right frame inset and Linux CSD overlay clears 58pt", async () => {
  const cases: Array<{ name: string; os: Os; area: Area; overlayTop: number }> = [
    { name: "Windows", os: "windows", area: WINDOWS_RIGHT, overlayTop: 51 },
    { name: "Linux CSD right", os: "linux", area: LINUX_RIGHT, overlayTop: 58 },
  ];

  for (const item of cases) {
    const pip = personaSession("default", "Pip");
    const app = await launch({
      os: item.os,
      area: item.area,
      storage: { "harness.daemonSessions": JSON.stringify([pip]) },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("id:composer-input");
    if (app.count("id:persona-welcome-engine")) {
      await app.type("id:composer-input", "Hello");
      await app.submit("id:composer-input");
    }
    await app.waitFor("id:persona-header-hitarea", { timeout: 10_000 });
    await app.press("id:persona-header-capsule");
    await app.waitFor("id:persona-info-drawer-docked", { timeout: 10_000 });
    await app.wait(250);

    const drawer = box(app, "id:persona-info-drawer");
    for (const selector of ["id:top-chrome-split", "id:top-chrome-persona-panel"]) {
      const control = box(app, selector);
      expect(control.x + control.width).toBeLessThanOrEqual(drawer.x - 12 + 1);
    }
    const dockedHeader = box(app, "id:persona-info-drawer-docked");
    expect(Math.abs(dockedHeader.y - item.overlayTop)).toBeLessThanOrEqual(1);
    expectNoChromeCollisions(
      app,
      1180,
      item.area,
      "id:persona-header-hitarea",
      ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
      ["id:top-chrome-split", "id:top-chrome-persona-panel"],
    );

    await app.setViewport(820, 780);
    await app.waitFor("id:persona-info-drawer-overlay", { timeout: 10_000 });
    await app.wait(250);
    const overlay = box(app, "id:persona-info-drawer");
    expect(Math.abs(overlay.y - item.overlayTop)).toBeLessThanOrEqual(1);
    const panel = box(app, "id:top-chrome-persona-panel");
    if (item.area.right) {
      expect(panel.x + panel.width).toBeLessThanOrEqual(820 - item.area.right - 12 + 1);
    }
  }
}, 90000);


test("split PersonaHeader clears its control capsule and OS captions on Windows and Linux CSD", async () => {
  for (const item of [
    { os: "windows" as const, area: WINDOWS_RIGHT },
    { os: "linux" as const, area: LINUX_RIGHT },
  ]) {
    const pip = personaSession("default", "Pip");
    const long = personaSession("longpersona", LONG_PERSONA);
    const app = await launch({
      os: item.os,
      area: item.area,
      storage: { "harness.daemonSessions": JSON.stringify([pip, long]) },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("id:composer-input");
    if (app.count("id:persona-welcome-engine")) {
      await app.type("id:composer-input", "Hello");
      await app.submit("id:composer-input");
    }
    await app.waitFor("id:persona-header-hitarea", { timeout: 10_000 });

    await app.dragAndHold("id:sidebar-persona-longpersona", { x: 860, y: 160 });
    await app.waitFor("id:split-drop-right");
    await app.drop();
    await app.waitFor("id:split-pane");
    await app.type("id:split-composer-input", "hello split persona");
    await app.press("id:split-send");
    await app.waitFor("id:split-pane >> id:persona-header-hitarea", { timeout: 10_000 });
    await app.wait(240);

    for (const phase of ["right", "left"] as const) {
      expectNoChromeCollisions(
        app,
        1180,
        item.area,
        "id:split-pane >> id:persona-header-hitarea",
        [],
        ["id:split-chrome-controls"],
      );
      const header = box(app, "id:split-pane >> id:persona-header-hitarea");
      const capsule = box(app, "id:split-chrome-controls");
      expect(header.width).toBeLessThanOrEqual(240);
      expect(intersects(header, capsule)).toBe(false);
      if (phase === "right") {
        await app.press("id:split-swap");
        await app.wait(220);
      }
    }
  }
}, 90000);

test("DocPill uses the same bounded center slot on Windows and Linux CSD", async () => {
  const dir = tempDir("pipi-cross-top-docs");
  const title = "A very long document title that must be truncated before caption buttons";
  const docPath = `${dir}/docs/long.md`;
  const files = { [docPath]: `# ${title}\n\nBody.\n` };
  for (const item of [
    { os: "windows" as const, area: WINDOWS_RIGHT },
    { os: "linux" as const, area: LINUX_RIGHT },
  ]) {
    const app = await launch({
      os: item.os,
      area: item.area,
      storage: {
        "harness.dataDir": dir,
        "harness.files": JSON.stringify(files),
        "harness.then": `1500:doc:${docPath}`,
        "pipi.prefs.v1": JSON.stringify({ sidebarOpen: false }),
      },
    });
    await app.waitFor("id:doc-pill", { timeout: 10_000 });
    await app.waitFor("id:top-chrome-sidebar");
    await app.setViewport(680, 700);
    await app.wait(220);

    expectNoChromeCollisions(
      app,
      680,
      item.area,
      "id:doc-pill",
      ["id:top-chrome-sidebar", "id:top-chrome-new-session", "id:top-chrome-back-parent"],
      ["id:top-chrome-split", "id:top-chrome-more"],
    );
    expect(box(app, "id:doc-pill").width).toBeLessThanOrEqual(360);
  }
}, 60000);

test("Onboarding clears the 58pt Linux CSD caption band and its horizontal insets", async () => {
  for (const area of [LINUX_RIGHT, LINUX_LEFT]) {
    const app = await launch({
      os: "linux",
      area,
      storage: {
        "harness.onboarding": "true",
        "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: false }),
      },
      waitForWelcome: false,
    });
    await app.waitFor("id:onboarding-titlebar");
    await app.setViewport(760, 780);
    await app.wait(180);

    const bar = box(app, "id:onboarding-titlebar");
    expect(Math.abs(bar.height - 58)).toBeLessThanOrEqual(1);
    const skip = box(app, "id:onboarding-skip");
    if (area.right) {
      expect(skip.x + skip.width).toBeLessThanOrEqual(760 - area.right - 12 + 1);
    }
    if (area.left) {
      await app.press("id:onboarding-continue");
      await app.waitFor("id:onboarding-welcome");
      expect(box(app, "id:onboarding-welcome").x).toBeGreaterThanOrEqual(area.left + 12 - 1);
    }
  }
}, 30000);

test("wallpaper HeaderBand suppresses the duplicate Windows/Linux hover hairline", async () => {
  for (const os of ["windows", "linux"] as const) {
    const area = os === "windows" ? WINDOWS_RIGHT : LINUX_RIGHT;
    const wallpapered = await launch({
      os,
      area,
      storage: { "harness.wallpaper": JSON.stringify({ kind: "shader", preset: "jelly", path: "shader:jelly" }) },
    });
    await wallpapered.press("id:sidebar-recents >> text:Refactor the transcript reducer");
    await wallpapered.waitFor("label:Conversation >> text:Refactor the transcript reducer");
    await wallpapered.hover("id:top-chrome-strip");
    await wallpapered.wait(180);
    expect(wallpapered.count("id:top-chrome-hover-bar")).toBe(0);
    expect(wallpapered.count("id:top-chrome-hover-bar-active")).toBe(0);

    const plain = await launch({ os, area });
    await plain.press("id:sidebar-recents >> text:Refactor the transcript reducer");
    await plain.waitFor("label:Conversation >> text:Refactor the transcript reducer");
    await plain.hover("id:top-chrome-strip");
    await plain.waitFor("id:top-chrome-hover-bar-active");
  }
}, 60000);
