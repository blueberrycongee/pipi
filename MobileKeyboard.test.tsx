import { open } from "nsh/test";
import type { App, ViewLayout } from "nsh/test";
import { nativeComputerTest } from "./dev/mobile-test";

const bottom = (view: ViewLayout) => view.y + view.height;
const right = (view: ViewLayout) => view.x + view.width;
const centerY = (view: ViewLayout) => view.y + view.height / 2;
const visible = (view: ViewLayout | null): view is ViewLayout =>
  !!view && !view.hidden && !view.clipped && view.height > 0 && view.width > 0;

async function sendComposer(app: App) {
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
}

async function verifyKeyboardLayout(persona: boolean) {
  const app = await open("./dev/MobileKeyboardApp.tsx", { network: "live", locale: "en-US" });
  await app.press("id:setup-manual");
  await app.type("id:pair-address", "127.0.0.1:47711");
  await app.type("id:pair-code", "TESTC0DE2345");
  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
  if (persona) {
    await app.waitFor("id:home-agent-default", { timeout: 20_000 });
    await app.press("id:home-agent-default");
    await app.waitFor("label:Message");
  } else {
    await app.waitUntil(() => app.enabled("id:keyboard-test-new-session"), { timeout: 20_000 });
    await app.press("id:keyboard-test-new-session");
    await app.waitFor("text:What are we building?");
  }
  await app.type("label:Message", "Please check the latest build");
  await sendComposer(app);
  const reply = "text:/^You said: Please check the latest build$/i";
  await app.waitFor(reply, { timeout: 20_000 });
  await app.press("id:keyboard-test-dismiss");
  await app.waitUntil(() => {
    const window = app.layout("id:keyboard-test-window");
    const viewport = app.layout("id:keyboard-test-viewport");
    return visible(window) && visible(viewport) && Math.abs(bottom(window) - bottom(viewport)) <= 1;
  });
  console.log("keyboard layout verified: down");
  await app.wait(3500);
  await app.type("label:Message", "The next change");
  for (const orientation of ["portrait", "landscape"]) {
    if (orientation === "landscape") await app.press("id:keyboard-test-rotate");
    const bounds = () => ({
      window: app.layout("id:keyboard-test-window"),
      viewport: app.layout("id:keyboard-test-viewport"),
      header: app.layout("id:chat-back"),
      reply: app.layout(reply),
      composer: app.layout("id:composer-docked"),
      field: app.layout("id:mobile-composer-field"),
      input: app.layout("id:mobile-composer-field >> label:Message"),
      send: app.layout("id:composer-send"),
      add: app.layout("id:composer-add"),
    });
    try {
      await app.waitUntil(() => {
        const { window, viewport, header, reply, composer, field, input, send, add } = bounds();
        return visible(window) && visible(viewport) &&
          (window.width > window.height) === (orientation === "landscape") &&
          bottom(window) - bottom(viewport) > 100 &&
          visible(header) && visible(reply) && visible(composer) && visible(field) && visible(input) && visible(send) && visible(add) &&
          reply.y >= bottom(header) && bottom(reply) <= composer.y &&
          input.y >= composer.y && add.y >= composer.y && add.width === 40 && add.height === 40 &&
          Math.abs(bottom(field) - bottom(add)) <= 1 &&
          Math.abs(centerY(input) - centerY(field)) <= 1 &&
          send.x >= field.x && right(send) <= right(field) + 1 &&
          send.y >= field.y && bottom(send) <= bottom(field) + 1 &&
          right(field) <= right(window) - 11 &&
          bottom(input) <= bottom(composer) && bottom(add) <= bottom(composer) &&
          !app.shows("id:composer-stop") &&
          bottom(composer) <= bottom(viewport) + 1;
      });
    } catch (error) {
      throw new Error(`${orientation}: latest reply and composer must be above the software keyboard: ${JSON.stringify(bounds())}`, { cause: error });
    }
    console.log(`keyboard layout verified: ${orientation}`);
    await app.wait(3500);
  }
  if (persona) return;
  await app.press("id:keyboard-test-rotate");
  await app.waitUntil(() => {
    const window = app.layout("id:keyboard-test-window");
    return visible(window) && window.height > window.width;
  });
  let attachmentSheet: { title?: string | null; buttons?: string[]; sheet?: boolean } | undefined;
  app.onDialog((dialog) => {
    attachmentSheet = { title: dialog.title, buttons: dialog.buttons, sheet: dialog.sheet };
    return null;
  });
  await app.press("id:composer-add");
  await app.waitUntil(() => attachmentSheet !== undefined);
  if (!attachmentSheet?.sheet || attachmentSheet.buttons?.length !== 3 || app.shows("id:composer-options-sheet")) {
    throw new Error(`plus must open only the compact attachment sheet: ${JSON.stringify(attachmentSheet)}`);
  }
  console.log("keyboard layout verified: compact attachment sheet");
  await app.wait(3500);
  await app.clear("label:Message");
  const restHeight = app.layout("label:Message")?.height ?? 0;
  await app.paste("label:Message", { text: "Please run the slow check. ".repeat(18).trim() });
  await app.waitUntil(() => (app.layout("label:Message")?.height ?? 0) > restHeight);
  await app.waitUntil(() => {
    const field = app.layout("id:mobile-composer-field");
    const add = app.layout("id:composer-add");
    return visible(field) && visible(add) && field.height > add.height && Math.abs(bottom(field) - bottom(add)) <= 1;
  });
  await app.clear("label:Message");
  await app.type("label:Message", "slow check");
  await sendComposer(app);
  await app.waitFor("id:composer-stop");
  await app.type("label:Message", "Another change");
  await app.waitFor("id:composer-send");
}

// npm run test:mobile -- MobileKeyboard.test.tsx --target ios
nativeComputerTest("the software keyboard leaves the latest reply and the Super Agent composer visible in portrait and landscape", () => verifyKeyboardLayout(true), 100_000);
nativeComputerTest("the software keyboard leaves the coding composer visible and the compact attachment sheet works", () => verifyKeyboardLayout(false), 100_000);
