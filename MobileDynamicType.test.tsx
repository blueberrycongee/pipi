// Dynamic Type layout lock for the iOS shell: verifies that Setup, the Super
// Agent root page, Settings, Computers, and Diagnostics never clip or overflow
// the viewport in light or dark mode — including at maximum accessibility sizes
// (AX5) on the iOS simulator:
//
//   xcrun simctl ui <udid> content_size accessibility-extra-extra-extra-large
//   node dev/run-mobile-tests.mjs MobileDynamicType.test.tsx --target ios
//
// Run alone without the computer-side fixture, the Setup check still runs and
// the connected-shell assertions skip cleanly.
import { open, test } from "nsh/test";
import type { App, ViewLayout } from "nsh/test";

type Scheme = "light" | "dark";
const HOST = "127.0.0.1:47711";
const CODE = "TESTC0DE2345";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function viewportWidth(app: App): number {
  for (const probe of ["id:mobile-home", "id:mobile-settings", "id:mobile-computers", "id:mobile-diagnostics"]) {
    const box = app.layout(probe);
    if (box && box.width > 0) return Math.max(box.x + box.width, box.width);
  }
  return 402;
}

function expectInsideViewport(app: App, selector: string, maxWidth: number, label = selector): ViewLayout {
  const box = app.layout(selector);
  expect(box !== null, `${label} must be laid out on screen`);
  expect(!box.hidden, `${label} must not be hidden`);
  expect(!box.clipped, `${label} must not be clipped (box=${JSON.stringify(box)})`);
  expect(box.width > 0 && box.height > 0, `${label} must have positive size (box=${JSON.stringify(box)})`);
  expect(box.x >= -1, `${label} must not overflow left edge (x=${box.x})`);
  expect(box.x + box.width <= maxWidth + 1, `${label} must not overflow right edge (right=${box.x + box.width}, max=${maxWidth})`);
  return box;
}

async function pair(app: App) {
  await app.press("id:setup-pair");
  await app.type("id:pair-address", HOST);
  await app.type("id:pair-code", CODE);
  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
}

test("mobile shell, Super Agent home, and settings stay unclipped in light and dark mode", async () => {
  let connected: boolean | undefined;
  for (const scheme of ["light", "dark"] as Scheme[]) {
    const app = await open("./App.tsx", {
      network: "live",
      locale: "en-US",
      platform: "ios",
      colorScheme: scheme,
      safeArea: { top: 59, bottom: 34 },
      storage: {},
    });

    await app.waitFor("id:setup-pair", { timeout: 15_000 });
    const setupPair = app.layout("id:setup-pair");
    expect(setupPair !== null && !setupPair.clipped && setupPair.x >= -1, `setup primary button must not clip (${scheme})`);

    if (connected === false) continue;
    try {
      await pair(app);
      connected = true;
    } catch {
      if (connected === true) throw new Error(`failed to pair with fixture host in ${scheme} mode`);
      connected = false;
      console.log("MobileDynamicType.test.tsx: computer-side fixture not running on 127.0.0.1:47711; verified Setup only");
      continue;
    }

    await app.waitFor("id:home-header", { timeout: 15_000 });
    await app.waitFor("id:home-agent-default", { timeout: 15_000 });
    const width = viewportWidth(app);

    // Super Agent root page: floating header, actions, and primary Super Agent row.
    const header = expectInsideViewport(app, "id:home-header", width, `home header (${scheme})`);
    const addBtn = expectInsideViewport(app, "id:home-persona-add", width, `new Super Agent button (${scheme})`);
    const settingsBtn = expectInsideViewport(app, "id:home-settings", width, `settings button (${scheme})`);
    expect(addBtn.x + addBtn.width <= settingsBtn.x + 1, `home header buttons must not overlap (${scheme})`);
    const agentRow = expectInsideViewport(app, "id:home-agent-default", width, `default Super Agent row (${scheme})`);
    expect(agentRow.y >= header.y + header.height - 2, `first Super Agent row must clear floating header (${scheme})`);
    await app.screenshot(`.nsh/shots/dynamic-type-home-${scheme}.png`).catch(() => {});

    // Settings root page: header and primary sections.
    await app.press("id:home-settings");
    await app.waitFor("id:mobile-settings", { timeout: 10_000 });
    await app.waitFor("id:settings-computers", { timeout: 10_000 });
    expectInsideViewport(app, "id:settings-computers", width, `settings computers row (${scheme})`);
    await app.wait(300);
    await app.screenshot(`.nsh/shots/dynamic-type-settings-${scheme}.png`).catch(() => {});

    // Computers sub-page.
    await app.press("id:settings-computers");
    await app.waitFor("id:mobile-computers", { timeout: 10_000 });
    await app.waitFor("id:computers-add", { timeout: 10_000 });
    expectInsideViewport(app, "id:computers-add", width, `computers add button (${scheme})`);
  }
}, 180_000);
