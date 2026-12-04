import { expect, open, test } from "nsh/test";

const launch = () =>
  open("./dev/MotionCraftFixture.tsx", {
    width: 640,
    height: 360,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });

test("RollingText keeps the outgoing line centered and holds its width through the morph", async () => {
  const app = await launch();
  await app.waitFor("text:Reading a deliberately long status line");
  const initial = app.layout("text:Reading a deliberately long status line")!;
  expect(initial).toBeTruthy();

  await app.press("id:motion-short");
  let outgoing: ReturnType<typeof app.layout> | undefined;
  let incoming: ReturnType<typeof app.layout> | undefined;
  for (let elapsed = 0; elapsed < 800 && !(outgoing && incoming); elapsed += 16) {
    await app.wait(16);
    outgoing = app.layout("text:Reading a deliberately long status line");
    incoming = app.layout("text:Done");
  }
  expect(outgoing).toBeTruthy();
  expect(incoming).toBeTruthy();
  expect(Math.abs(outgoing!.y + outgoing!.height / 2 - (incoming!.y + incoming!.height / 2))).toBeLessThanOrEqual(1);
  expect(outgoing!.width).toBeGreaterThanOrEqual(initial.width - 1);
});

