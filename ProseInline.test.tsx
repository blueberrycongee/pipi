import { expect, open, test } from "nsh/test";

function measured(app: { texts(): string[] }): Record<string, { width: number; height: number; attachments: number }> | undefined {
  const encoded = app.texts().find((text) => text.startsWith("{\"") && text.includes("veiled"));
  if (!encoded) return undefined;
  try {
    return JSON.parse(encoded) as Record<string, { width: number; height: number; attachments: number }>;
  } catch {
    return undefined;
  }
}

test("an inline code span keeps one logical box while the veil cuts it for color", async () => {
  const app = await open("./dev/ProseInlineStage.tsx", { width: 500, height: 240 });
  await app.waitUntil(() => {
    const widths = measured(app);
    return widths?.settled !== undefined && widths.veiled !== undefined;
  });
  const widths = measured(app)!;
  expect(widths.veiled.attachments).toBe(widths.settled.attachments);
  expect(widths.veiled.attachments).toBe(2);
  expect(Math.abs(widths.veiled.width - widths.settled.width)).toBeLessThan(0.01);
});

test("inline code stays on the integer document and bubble line grids", async () => {
  const app = await open("./dev/ProseInlineStage.tsx", { width: 500, height: 240, platform: "macos" });
  await app.waitUntil(() => {
    const sizes = measured(app);
    return sizes?.settled !== undefined && sizes.bubbleSettled !== undefined && sizes.bubbleVeiled !== undefined;
  });
  const sizes = measured(app)!;
  expect(Math.abs(sizes.settled.height - 23)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(sizes.veiled.height - 23)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(sizes.bubbleSettled.height - 20)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(sizes.bubbleVeiled.height - 20)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(sizes.bubbleVeiled.width - sizes.bubbleSettled.width)).toBeLessThan(0.01);
});

const TILDE_REPRO_REPLY = [
  "- **单路生成速度 (Decode)**：在 48~64 卡 + 400G IB 互联下，单并发输出速度可以轻松做到 **80~150+ tok/s**。",
  "",
  "前面用了 ~4 张卡；Prefill，8~9 台节点专职做大专家并行 (EP) 的 Decode，把延迟和吞吐同时拉满。",
  "",
  "检查 ~/code 和 ~/docs 目录，保留 ~~删除内容~~，以及 `48~64` 和 [site](https://example.com/~user/a~b)。",
].join("\n");

test("single-tilde numeric ranges and home paths render without strikethrough or backslashes while ~~strike~~ still works", async () => {
  const app = await open("./Harness.tsx", {
    width: 990,
    height: 780,
    platform: "macos",
    locale: "zh-Hans-CN",
    colorScheme: "light",
    storage: { "harness.scenario": "stream", "harness.reply": TILDE_REPRO_REPLY },
  });
  await app.waitFor("text:今天要构建什么？", { timeout: 20000 });
  await app.type("label:消息", "render tilde ranges");
  await app.submit("label:消息");
  await app.waitFor("label:复制回复", { timeout: 90000 });
  await app.waitFor("text:/80~150\\+ tok\\/s/");

  const allText = app.texts().join("\n");
  expect(allText).toContain("48~64");
  expect(allText).toContain("80~150+ tok/s");
  expect(allText).toContain("8~9");
  expect(allText).toContain("~/code");
  expect(allText).toContain("~/docs");
  expect(allText).toContain("删除内容");
  expect(allText).not.toContain("\\~");
  expect(allText).not.toContain("4864");
  expect(allText).not.toContain("80150");
  expect(allText).not.toContain("**80");

  const boldRange = app.spanStyle("text:80~150+ tok/s");
  expect(boldRange.fontWeight).toBeGreaterThanOrEqual(500);
  expect(boldRange.lineThrough).toBe(false);

  const plainRange = app.spanStyle("text:48~64 >> nth=0");
  expect(plainRange.lineThrough).toBe(false);

  const prefillRange = app.spanStyle("text:8~9");
  expect(prefillRange.lineThrough).toBe(false);

  const homeRange = app.spanStyle("text:~/code");
  expect(homeRange.lineThrough).toBe(false);

  const strikeSpan = app.spanStyle("text:删除内容");
  expect(strikeSpan.lineThrough).toBe(true);
}, 120000);
