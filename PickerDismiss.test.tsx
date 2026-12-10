// Pressing elsewhere closes what the composer opened — the chips' pickers and
// the slash menu — and the press still lands where it went. The engine's own
// menus are `Overlay`s and get this for free; the slash menu is anchored to the
// composer's column, so what it opens over is dismissed by a press outside it.
//
//   nsh test PickerDismiss.test.tsx
import { expect, open, test } from "nsh/test";
import { ROW } from "./ui/styles";

const launch = (scenario = "history", locale = "en-US") =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale, storage: { "harness.scenario": scenario } });

const MESSAGE = "label:Message";
const MENU = "label:Commands";

test("the engine panel closes on a press in the conversation", async () => {
  const app = await launch();
  await app.waitFor("text:Here is the plan.");
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("text:Finished in under 1 second");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
});

test("the sidebar closes the model picker", async () => {
  const app = await launch();
  await app.waitFor("text:Here is the plan.");
  await app.type(MESSAGE, "/model");
  await app.waitFor(MENU);
  await app.submit(MESSAGE);
  await app.waitUntil(() => app.value(MESSAGE) === "/model ");
  await app.submit(MESSAGE);
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("text:Workspaces");
  await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
});

test("the slash menu closes on a press in the conversation, and stays closed until a new slash", async () => {
  const app = await launch();
  await app.waitFor("text:Here is the plan.");
  await app.type(MESSAGE, "/mod");
  await app.waitFor(MENU);
  await app.press("text:Finished in under 1 second");
  await app.waitUntil(() => app.count(MENU) === 0);
  // The draft is left as it was, as Escape leaves it: the line sends as written.
  expect(app.value(MESSAGE)).toBe("/mod");
  await app.type(MESSAGE, "e");
  await app.wait(300);
  expect(app.count(MENU)).toBe(0);
  await app.clear(MESSAGE);
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
});

test("opening a composer picker closes the slash menu under it", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.type(MESSAGE, "/");
  await app.waitFor(MENU);
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.waitUntil(() => app.count(MENU) === 0);
});

test("cancelling a phone attachment sheet adds nothing and leaves the composer's native focus undisturbed", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    storage: { "harness.scenario": "history" },
  });
  await app.waitFor("id:composer-add");
  let attachmentSheet: { sheet?: boolean } | undefined;
  app.onDialog((dialog) => {
    attachmentSheet = { sheet: dialog.sheet };
    return null;
  });
  await app.press("id:composer-add");
  await app.waitUntil(() => attachmentSheet?.sheet === true);
  expect(app.value("id:composer-input") ?? "").toBe("");
  expect(app.count("id:composer-image")).toBe(0);
  expect(app.count("id:composer-options-sheet")).toBe(0);

  await app.keyboard.press("a");
  await app.wait(150);
  expect(app.value("id:composer-input") ?? "").toBe("a");
}, 20000);

test("permission popover marks only the active runtime mode as selected when opened by click", async () => {
  // Menu rows use focus-visible:bg-accent rather than focus:bg-accent so opening a Popover
  // by pointer click never paints a solid accent over the first non-selected item.
  expect(ROW).toContain("focus-visible:bg-accent");
  expect(ROW).not.toContain(" focus:bg-accent");

  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:composer-permission");
  await app.press("id:composer-permission");
  await app.waitFor("id:permission-option-full-access");

  expect(app.accessibility("id:permission-option-approval-required")?.selected).toBe(false);
  expect(app.accessibility("id:permission-option-auto-accept-edits")?.selected).toBe(false);
  expect(app.accessibility("id:permission-option-full-access")?.selected).toBe(true);

  await app.press("id:permission-option-auto-accept-edits");
  await app.waitUntil(() => app.count("id:permission-option-full-access") === 0);

  await app.press("id:composer-permission");
  await app.waitFor("id:permission-option-auto-accept-edits");
  expect(app.accessibility("id:permission-option-approval-required")?.selected).toBe(false);
  expect(app.accessibility("id:permission-option-auto-accept-edits")?.selected).toBe(true);
  expect(app.accessibility("id:permission-option-full-access")?.selected).toBe(false);
});
