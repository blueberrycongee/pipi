// The redesigned iOS composer: native Return/newline behavior, native paste,
// the floating three-part capsule and its embedded send/stop/attachment chrome.
import { expect, open, test } from "nsh/test";

const phoneHarness = (scenario = "history") =>
  open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    safeArea: { top: 59, bottom: 34 },
    storage: { "harness.scenario": scenario },
  });

const bottom = (box: { y: number; height: number }) => box.y + box.height;
const right = (box: { x: number; width: number }) => box.x + box.width;

test("the mobile capsule uses native newline and paste insertion", async () => {
  const app = await phoneHarness();
  await app.waitFor("label:Message");

  const docked = app.layout("id:composer-docked")!;
  const row = app.layout("id:mobile-composer-row")!;
  const field = app.layout("id:mobile-composer-field")!;
  const add = app.layout("id:composer-add")!;
  const input = app.layout("id:composer-input")!;
  const hint = app.layout("id:composer-placeholder")!;
  expect(docked.height).toBe(60);
  expect(row.x).toBe(12);
  expect(right(row)).toBe(378);
  expect(field.height).toBe(44);
  expect(add.width).toBe(40);
  expect(add.height).toBe(40);
  expect(Math.abs(bottom(add) - bottom(field))).toBeLessThanOrEqual(1);
  expect(Math.abs(hint.x - input.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(hint.y - input.y)).toBeLessThanOrEqual(1);

  // Plain text paste is the input's own native insertion: no draft splice and no attachment.
  await app.paste("id:composer-input", { text: "one\ntwo\nthree" });
  await app.waitUntil(() => (app.layout("id:composer-input")?.height ?? 0) >= 66);
  expect(app.count("id:mobile-composer-attachments")).toBe(0);
  expect(app.layout("id:mobile-composer-field")!.height).toBeGreaterThan(80);

  // Return is a newline on the phone, never a send; only the blue send ball sends.
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "hello from return");
  await app.keyboard.press("enter");
  await app.waitUntil(() => (app.layout("id:composer-input")?.height ?? 0) >= 44);
  expect(!app.texts().some((text) => text.includes("You said: hello from return")));
  await app.press("id:composer-send");
  await app.waitFor("text:/hello from return/i", { timeout: 20_000 });
}, 30_000);

test("the embedded action is send with content, stop while empty and running, and send again for a follow-up", async () => {
  const app = await phoneHarness("slow");
  await app.waitFor("label:Message");

  expect(app.count("id:composer-send")).toBe(0);
  expect(app.count("id:composer-stop")).toBe(0);
  await app.type("id:composer-input", "slow check");
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  const field = app.layout("id:mobile-composer-field")!;
  const send = app.layout("id:composer-send")!;
  expect(send.width).toBe(32);
  expect(send.height).toBe(32);
  expect(send.x >= field.x && right(send) <= right(field) + 1 && send.y >= field.y && bottom(send) <= bottom(field) + 1).toBe(true);

  await app.press("id:composer-send");
  await app.waitFor("id:composer-stop", { timeout: 20_000 });
  expect(app.count("id:composer-send")).toBe(0);
  const stop = app.layout("id:composer-stop")!;
  expect(stop.width).toBe(32);
  expect(stop.height).toBe(32);
  expect(stop.x >= field.x && right(stop) <= right(field) + 1).toBe(true);

  await app.type("id:composer-input", "second message while running");
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  expect(app.count("id:composer-stop")).toBe(0);
  await app.press("id:composer-send");
  await app.waitFor("text:/second message while running/i", { timeout: 25_000 });
}, 45_000);

test("pasted images live inside the capsule with an always-visible remove badge", async () => {
  const app = await phoneHarness();
  await app.waitFor("label:Message");
  await app.paste("id:composer-input", { files: ["icon.png"] });
  await app.waitFor("id:composer-image", { timeout: 10_000 });

  const field = app.layout("id:mobile-composer-field")!;
  const tray = app.layout("id:mobile-composer-attachments")!;
  const image = app.layout("id:composer-image")!;
  const remove = app.layout("id:composer-attachment-remove")!;
  expect(tray.y >= field.y && bottom(tray) <= bottom(field)).toBe(true);
  expect(image.width).toBe(64);
  expect(image.height).toBe(64);
  expect(image.x >= field.x && right(image) <= right(field) && image.y >= field.y && bottom(image) <= bottom(field)).toBe(true);
  expect(remove.hidden).toBe(false);
  expect(remove.width).toBe(24);
  expect(remove.height).toBe(24);

  await app.press("id:composer-attachment-remove");
  await app.waitUntil(() => app.count("id:composer-image") === 0);
}, 30_000);

test("the plus button opens a compact native action sheet, never the options drawer", async () => {
  const app = await phoneHarness();
  await app.waitFor("label:Message");
  let seen: { title?: string | null; buttons?: string[]; sheet?: boolean } | undefined;
  app.onDialog((dialog) => {
    seen = { title: dialog.title, buttons: dialog.buttons, sheet: dialog.sheet };
    return null;
  });
  await app.press("id:composer-add");
  await app.waitUntil(() => seen !== undefined);
  expect(seen).toEqual({ title: "Add to message", buttons: ["Photo Library", "Choose File", "Cancel"], sheet: true });
  expect(app.count("id:composer-options-sheet")).toBe(0);
}, 30_000);
