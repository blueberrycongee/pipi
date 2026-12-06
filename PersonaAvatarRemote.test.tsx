import { expect, open, test } from "nsh/test";

test("remote persona avatar paths resolve once into renderable images, and failed reads fall back to the mascot", async () => {
  const app = await open("./dev/PersonaAvatarRemoteStage.tsx", { width: 420, height: 220, platform: "ios", locale: "en-US" });
  await app.waitUntil(() => app.storage()["stage.validReads"] === "1" && app.storage()["stage.missingReads"] === "1", { timeout: 5000 });
  await app.waitUntil(() => app.count("label:Super Agent avatar") === 2, { timeout: 5000 });
  expect(app.count("label:Super Agent avatar")).toBe(2);
});
