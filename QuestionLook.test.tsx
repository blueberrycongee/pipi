// The agent's stepped question card taking over the bottom dock in place:
// single-question focus, folded "Other…" option, clean centered width, and clear progress across steps.
//
//   nsh test QuestionLook.test.tsx --target macos   # writes .nsh/shots/question-*.png
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

type Scheme = "dark" | "light";

let drawn = true;
async function shot(app: App, path: string) {
  if (!drawn) return;
  try {
    await app.screenshot(path);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    drawn = false;
  }
}

const launch = (colorScheme: Scheme) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", colorScheme, storage: { "harness.scenario": "history" } });

test("the stepped question card", async () => {
  for (const scheme of ["dark", "light"] as Scheme[]) {
    drawn = true;
    const app = await launch(scheme);
    await app.waitFor("text:Here is the plan.");
    await app.type("label:Message", "ask a question");
    await app.submit("label:Message");
    await app.waitFor("id:question-form");
    await app.waitFor("text:Which fruit should we use for the recipe?");
    const card = app.layout("id:composer-question-card")!;
    const column = app.layout("id:composer-column")!;
    expect(card).toBeTruthy();
    expect(column).toBeTruthy();
    expect(card.width).toBeLessThanOrEqual(680.5);
    // Centered horizontally within the composer column.
    const leftGap = card.x - column.x;
    const rightGap = column.x + column.width - (card.x + card.width);
    expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1);
    // Bottom dock is taken over cleanly without stacking the three-island bar beneath it.
    expect(app.count("id:composer-message-bar")).toBe(0);
    expect(app.count("id:question-to-draft")).toBe(1);
    await shot(app, `.nsh/shots/question-${scheme}.png`);

    // Expanding "Other…" inline on step 1
    if (scheme === "light") {
      await app.press("text:Other…");
      await app.type("label:Custom answer for Which fruit should we use for the recipe?", "Mango");
      await shot(app, ".nsh/shots/question-other-light.png");
      await app.press("id:question-next");
    } else {
      // Choosing a standard radio option auto-advances to step 2
      await app.press("text:Pear");
    }

    await app.waitFor("text:Which toppings do you want?");
    await app.press("text:Honey");
    await app.press("text:Yogurt");
    await shot(app, `.nsh/shots/question-picked-${scheme}.png`);
  }
}, 120000);
