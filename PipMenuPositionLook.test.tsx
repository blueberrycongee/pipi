import { expect, open, test } from "nsh/test";

// Personal Agent message-menu placement across window widths and appearances.
//
//   nsh test PipMenuPositionLook.test.tsx --target macos

const WIDE =
  "GitHub Release: https://github.com/blueberrycongee/pipi/releases/tag/v0.2.46 (12 assets live, non draft / non prerelease) " +
  "Release CI: https://github.com/blueberrycongee/pipi/actions/runs/46174787466 (macOS signed notarized / Windows / Linux / GitHub Release all green) " +
  "Git commits and verification details fill this bubble so it becomes very wide in the conversation.";

const inside = (menu: { x: number; y: number; width: number; height: number } | null, width: number, height: number) => {
  expect(menu).toBeTruthy();
  expect(menu!.x).toBeGreaterThanOrEqual(12);
  expect(menu!.y).toBeGreaterThanOrEqual(12);
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(width - 12);
  expect(menu!.y + menu!.height).toBeLessThanOrEqual(height - 12);
};

for (const colorScheme of ["light", "dark"] as const) {
  test(`message menu placement stays inside and restrained ${colorScheme}`, async () => {
    const history = JSON.stringify([
      { role: "assistant", content: [{ type: "text", text: WIDE }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
      { role: "user", content: WIDE, timestamp: 2 },
    ]);
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 820,
      platform: "macos",
      locale: "zh-CN",
      colorScheme,
      clock: {},
      storage: { "harness.scenario": "history", "harness.history": history },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("id:pip-sms-bubble");
    await app.waitFor("id:message-bubble");

    const openIncoming = async () => {
      await app.press("id:pip-sms-bubble >> id:pip-message-actions");
      await app.waitFor("id:pip-message-menu");
      await app.wait(180);
    };
    const openOutgoing = async () => {
      await app.press("id:message-bubble >> id:pip-message-actions");
      await app.waitFor("id:pip-message-menu");
      await app.wait(180);
    };
    const close = async () => {
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:pip-message-menu"));
    };
    const holdIncoming = async () => {
      await app.longPress("id:pip-sms-bubble");
      await app.waitFor("id:pip-tapback-capsule");
      await app.wait(180);
      expect(app.shows("id:pip-menu-reply")).toBe(false);
    };
    const holdOutgoing = async () => {
      await app.longPress("id:message-bubble");
      await app.waitFor("id:pip-tapback-capsule");
      await app.wait(180);
      expect(app.shows("id:pip-menu-reply")).toBe(false);
    };

    await openIncoming();
    inside(app.layout("id:pip-message-menu"), 1180, 820);
    await app.screenshot(`.nsh/shots/pip-menu-wide-regular-${colorScheme}.png`);

    await app.press("id:pip-menu-stickers");
    await app.waitFor("id:pip-sticker-panel");
    await app.wait(180);
    inside(app.layout("id:pip-message-menu"), 1180, 820);
    await app.screenshot(`.nsh/shots/pip-menu-wide-stickers-${colorScheme}.png`);
    await close();

    await openOutgoing();
    inside(app.layout("id:pip-message-menu"), 1180, 820);
    await app.screenshot(`.nsh/shots/pip-menu-outgoing-regular-${colorScheme}.png`);
    await close();

    await holdIncoming();
    inside(app.layout("id:pip-message-menu"), 1180, 820);
    const capsule = app.layout("id:pip-message-menu")!;
    const nameplate = app.layout("id:persona-header-capsule")!;
    expect(capsule.y + capsule.height <= nameplate.y || capsule.y >= nameplate.y + nameplate.height).toBe(true);
    await app.screenshot(`.nsh/shots/pip-tapback-incoming-regular-${colorScheme}.png`);
    await close();

    await holdOutgoing();
    inside(app.layout("id:pip-message-menu"), 1180, 820);
    await app.screenshot(`.nsh/shots/pip-tapback-outgoing-regular-${colorScheme}.png`);
    await close();

    await app.setViewport(800, 700);
    await openIncoming();
    inside(app.layout("id:pip-message-menu"), 800, 700);
    await app.screenshot(`.nsh/shots/pip-menu-wide-narrow-${colorScheme}.png`);
    await close();

    await holdIncoming();
    inside(app.layout("id:pip-message-menu"), 800, 700);
    await app.screenshot(`.nsh/shots/pip-tapback-incoming-narrow-${colorScheme}.png`);
    await close();

    await openOutgoing();
    inside(app.layout("id:pip-message-menu"), 800, 700);
    await app.screenshot(`.nsh/shots/pip-menu-outgoing-narrow-${colorScheme}.png`);
  }, 60000);
}
