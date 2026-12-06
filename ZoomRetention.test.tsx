import { expect, open, test } from "nsh/test";

test("the zoom layer releases its outgoing content after the close transition", async () => {
  const app = await open("./dev/ZoomLayerStage.tsx", { width: 640, height: 480, platform: "macos", locale: "en-US" });
  await app.waitFor("text:retained zoom content");
  await app.waitFor("text:retained");
  await app.keyboard.press("escape");
  await app.waitFor("text:released");
  expect(app.count("text:retained zoom content")).toBe(0);
}, 10000);

test("the phone stage zoom reads function captions, fills the stage, and releases on exit", async () => {
  const app = await open("./dev/ZoomMobileStage.tsx", { width: 390, height: 844, platform: "ios", locale: "en-US" });
  await app.waitFor("text:retained");
  await app.waitFor("text:function caption");
  await app.waitFor("text:2 / 5");
  const body = app.layout("id:zoom-stage-body")!;
  expect(body.width).toBe(390);
  expect(body.x).toBe(0);

  await app.keyboard.press("escape");
  await app.waitFor("text:released");
  expect(app.count("id:zoom-stage-body")).toBe(0);
}, 10000);
