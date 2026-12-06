// The conversation's stage (`lib/layout.ts`):
// - Coding sessions stay centered on a 960pt stage (24pt off pane edges), with
//   prose 760pt, code filling the stage, and sent bubbles min(70%, 580pt).
// - Super Agent (Pip) runs edge-pinned full pane width: composer 16pt off pane
//   edges (20pt in a split), bubbles min(62.5%, 720pt) for outgoing & incoming
//   text, and min(80%, 960pt) for incoming code/tables/media past the 40pt avatar.
//
//   nsh test StageGeometry.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const PARA = "Stage paragraph. " + "The reply keeps a reading measure while its code takes the whole stage, ".repeat(10).trim();
const CODE = "const stage = [" + Array.from({ length: 40 }, (_, i) => `"cell-${i}"`).join(", ") + "];";
const REPLY = `${PARA}\n\n\`\`\`ts\n${CODE}\n\`\`\``;
const PROMPT = "a long prompt that wraps across the whole bubble ".repeat(8).trim();

type Box = { x: number; y: number; width: number; height: number };
type Stage = { left: number; right: number; width: number };

/** Layout rounds to whole points. */
const near = (actual: number, expected: number, slack = 1) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(slack);
/** A wrapped text fills its cap to within one word (layout rounds to whole points). */
const fills = (width: number, cap: number) => {
  expect(width).toBeLessThanOrEqual(cap + 1);
  expect(width).toBeGreaterThan(cap - 48);
};

function stageOf(pane: Box, pad: number, sms = false): Stage {
  const inner = pane.width - 2 * pad;
  const width = sms ? inner : Math.min(inner, 960);
  const left = pane.x + (pane.width - width) / 2;
  return { left, right: left + width, width };
}

function box(app: App, selector: string): Box {
  const found = app.layout(selector);
  expect(found).toBeTruthy();
  return found!;
}

function expectOnStage(column: Box, stage: Stage) {
  near(column.x, stage.left);
  near(column.width, stage.width);
}

async function launch(paneWidth: number) {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.reply": REPLY },
  });
  await app.waitFor("text:What are we building?");
  // The pane is the window less the sidebar and the sheet's inset.
  const pane = box(app, "id:composer-hero");
  await app.setViewport(1180 + paneWidth - pane.width, 900);
  await app.wait(300);
  near(box(app, "id:composer-hero").width, paneWidth);
  return app;
}

for (const paneWidth of [520, 860, 1200]) {
  test(`a ${paneWidth}pt pane: coding stays centered at 960pt while Pip runs edge-pinned full width`, async () => {
    const app = await launch(paneWidth);
    const hero = stageOf(box(app, "id:composer-hero"), 24, false);
    expectOnStage(box(app, "id:composer-column"), hero);

    // A coding session.
    await app.type("label:Message", PROMPT);
    await app.submit("label:Message");
    await app.waitFor("label:Copy code", { timeout: 20000 });
    await app.wait(300);
    const pane = box(app, "label:Conversation");
    const stage = stageOf(pane, 24, false);
    expect(stage).toEqual(hero);
    const composer = box(app, "id:composer-column");
    expectOnStage(composer, stage);

    const sent = box(app, "id:message-bubble >> nth=0");
    near(sent.x + sent.width, stage.right);
    fills(sent.width, Math.min(stage.width * 0.7, 580));

    const para = box(app, `text:${PARA}`);
    near(para.x, stage.left);
    fills(para.width, Math.min(stage.width, 760));

    // The code card runs to the stage's right rail (its copy button sits just inside it), past the prose's measure.
    const copy = box(app, "label:Copy code");
    expect(copy.x + copy.width).toBeLessThanOrEqual(stage.right);
    expect(copy.x + copy.width).toBeGreaterThan(stage.right - 12);
    if (stage.width > 760) expect(copy.x).toBeGreaterThan(stage.left + 760);

    // Pip: edge-pinned full pane width (16pt composer inset, full-width transcript rail).
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Hey, I'm Pip.");
    await app.wait(300);
    const pipComposerStage = stageOf(pane, 16, true);
    expectOnStage(box(app, "id:composer-column"), pipComposerStage);

    await app.type("label:Message", PROMPT);
    await app.submit("label:Message");
    await app.waitUntil(() => app.count("id:pip-sms-bubble") >= 2, { timeout: 20000 });
    await app.wait(1500);
    expectOnStage(box(app, "id:composer-column"), pipComposerStage);

    const sms = box(app, "id:message-bubble >> nth=0");
    const listPad = Math.round(pane.x + pane.width - (sms.x + sms.width));
    expect([16, 24]).toContain(listPad);
    const smsStage = stageOf(pane, listPad, true);
    if (paneWidth > 1024) expect(smsStage.width).toBeGreaterThan(960);

    near(sms.x + sms.width, smsStage.right);
    fills(sms.width, Math.min(smsStage.width * 0.625, 720));

    const rail = smsStage.width - 40;
    const text = box(app, "id:pip-sms-bubble >> nth=0");
    near(text.x, smsStage.left + 40);
    fills(text.width, Math.min(rail * 0.625, 720));
    const wide = box(app, "id:pip-sms-bubble >> nth=1");
    near(wide.x, smsStage.left + 40);
    near(wide.width, Math.min(rail * 0.8, 960), 1);
  }, 120000);
}

test("a split pane's composer stands on its transcript's 20pt stage", async () => {
  const app = await launch(860);
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");
  await app.type("id:split-composer-input", PROMPT);
  await app.press("id:split-send");
  await app.waitUntil(() => app.count("id:split-pane >> id:pip-sms-bubble") >= 2, { timeout: 20000 });
  await app.wait(1500);

  const stage = stageOf(box(app, "id:split-pane"), 20, true);
  expectOnStage(box(app, "id:split-pane >> id:composer-column"), stage);
  const sms = box(app, "id:split-pane >> id:message-bubble >> nth=0");
  near(sms.x + sms.width, stage.right);
  fills(sms.width, Math.min(stage.width * 0.625, 720));
  const text = box(app, "id:split-pane >> id:pip-sms-bubble >> nth=0");
  near(text.x, stage.left + 40);
  fills(text.width, Math.min((stage.width - 40) * 0.625, 720));
}, 120000);
