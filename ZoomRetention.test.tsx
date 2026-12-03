import { expect, open, test } from "nsh/test";

test("the zoom layer releases its outgoing content after the close transition", async () => {
  const app = await open("./dev/ZoomLayerStage.tsx", { width: 640, height: 480, platform: "macos", locale: "en-US" });
  await app.waitFor("text:retained zoom content");
  await app.waitFor("text:retained");
  await app.keyboard.press("escape");
  await app.waitFor("text:released");
  expect(app.count("text:retained zoom content")).toBe(0);
}, 10000);
