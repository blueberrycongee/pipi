import { expect, open, test } from "nsh/test";

test("silent catch-up opens a one-frame no-animation reconciliation window", async () => {
  const app = await open("./dev/ReconcileSilentStage.tsx", { width: 390, height: 844, platform: "ios", locale: "en-US" });
  await app.waitFor("id:reconcile-trigger");
  await app.press("id:reconcile-trigger");
  await app.waitFor("text:saw silent reconcile");
  expect(app.count("text:never silent")).toBe(0);
}, 10000);
