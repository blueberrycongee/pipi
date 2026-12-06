import { expect, open, test } from "nsh/test";
import { mobileSheetBottomPadding } from "./ui/MobileSheet";

test("the phone persona form scrolls and does not steal focus as the sheet enters", async () => {
  const app = await open("./dev/PersonaCreateSheetStage.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    safeArea: { top: 59, bottom: 34 },
  });
  await app.waitFor("id:mobile-persona-create");
  expect(app.count("id:mobile-persona-create-scroll")).toBe(1);

  await app.keyboard.press("a");
  await app.wait(150);
  expect(app.value("id:persona-name-input") ?? "").toBe("");
}, 10000);

test("the phone sheet keeps only the home-indicator pad while the native sheet rides the keyboard", () => {
  expect(mobileSheetBottomPadding(34, 0)).toBe(42);
  expect(mobileSheetBottomPadding(34, 336)).toBe(8);
  expect(mobileSheetBottomPadding(0, 0)).toBe(8);
});
