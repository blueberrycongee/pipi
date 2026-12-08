import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// Phone-native bubble interactions: no desktop hover bridge, long-press opens
// the tapback/action page sheet rather than the mouse menu, bubbles read at
// phone widths and type, and Select Text gets its own selectable sheet.
//
//   nsh test MobileBubbleSheet.test.tsx

const LONG_INCOMING =
  "Mobile bubble reading text keeps going with enough words to reach the maximum width of the phone conversation rail, so the measurement proves the desktop density cap is gone. " +
  "It adds a second long sentence for wrapping and gives the headless layout enough content to fill the bubble.";
const LONG_OUTGOING =
  "This outgoing phone bubble also carries enough words to reach its maximum width and verify the touch-first reading cap. " +
  "A final sentence keeps it comfortably beyond the old desktop measure.";

const history = JSON.stringify([
  { role: "assistant", content: [{ type: "text", text: LONG_INCOMING }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  { role: "user", content: LONG_OUTGOING, timestamp: 2 },
]);

const launch = () =>
  open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "history", "harness.history": history },
  });

async function openPersonaConversation(app: App) {
  if (app.shows("label:Show sidebar")) await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-sms-bubble", { timeout: 10_000 });
  await app.waitFor("id:message-bubble", { timeout: 10_000 });
}

test("phone bubbles use touch reading width and type without desktop hover hit areas", async () => {
  const app = await launch();
  await openPersonaConversation(app);

  expect(app.count("id:pip-message-actions")).toBe(0);
  expect(app.count("id:pip-message-actions-bridge")).toBe(0);

  const incoming = app.layout("id:pip-sms-bubble");
  const outgoing = app.layout("id:message-bubble");
  expect(incoming).toBeTruthy();
  expect(outgoing).toBeTruthy();
  // A 390pt phone stage with 16pt rails offers 358pt: 82% is ~294pt, clearly
  // wider than desktop's 62.5% (~224pt), while still inset from the edges.
  expect(incoming!.width).toBeGreaterThan(270);
  expect(incoming!.width).toBeLessThan(310);
  expect(outgoing!.width).toBeGreaterThan(270);
  expect(outgoing!.width).toBeLessThan(310);

  const incomingType = app.spanStyle("id:pip-sms-bubble >> text:/^Mobile bubble reading text/");
  const outgoingType = app.spanStyle("id:message-bubble >> text:/^This outgoing phone bubble/");
  expect(incomingType.fontSize).toBe(16);
  expect(incomingType.lineHeight).toBe(22);
  expect(outgoingType.fontSize).toBe(16);
  expect(outgoingType.lineHeight).toBe(22);
}, 30000);

test("long press opens the mobile tapback sheet, never the desktop menu or sticker drawer", async () => {
  const app = await launch();
  await openPersonaConversation(app);

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:mobile-bubble-actions");
  expect(app.shows("id:mobile-bubble-tapback-row")).toBe(true);
  expect(app.shows("id:mobile-bubble-copy")).toBe(true);
  expect(app.shows("id:mobile-bubble-reply")).toBe(true);
  expect(app.shows("id:mobile-bubble-select")).toBe(true);
  expect(app.shows("id:pip-message-menu")).toBe(false);
  expect(app.shows("id:pip-tapback-capsule")).toBe(false);
  expect(app.shows("id:pip-sticker-panel")).toBe(false);

  await app.press("id:mobile-bubble-tapback-❤️");
  await app.waitFor("id:pip-message-tapback");
  await app.waitUntil(() => !app.shows("id:mobile-bubble-actions"));

  await app.longPress("id:message-bubble");
  await app.waitFor("id:mobile-bubble-actions");
  expect(app.shows("id:pip-message-menu")).toBe(false);
  await app.press("id:mobile-bubble-reply");
  await app.waitFor("id:pip-reply-focus-layer");
  await app.waitUntil(() => !app.shows("id:mobile-bubble-actions"));
  expect(app.shows("id:pip-sticker-panel")).toBe(false);
}, 30000);

test("select text moves the sheet to a scrollable selectable transcript view", async () => {
  const app = await launch();
  await openPersonaConversation(app);

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:mobile-bubble-actions");
  await app.press("id:mobile-bubble-select");
  await app.waitFor("id:mobile-bubble-select-text");
  expect(app.shows("id:mobile-bubble-actions")).toBe(false);
  expect(app.shows("id:pip-message-menu")).toBe(false);
  expect(app.spanStyle("id:mobile-bubble-select-text >> text:/^Mobile bubble reading text/").fontSize).toBe(16);
  expect(app.layout("id:mobile-bubble-select-scroll")!.height).toBeGreaterThan(80);
}, 30000);
