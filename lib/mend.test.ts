import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import type { TextViewBlock, TextViewInline } from "nsh/base";
import { closeHangingInline, mendStreamingMarkdown } from "./mend";
import { clearProseState, flatInlineText, pipBubbleRows, proseRows } from "../views/Prose";
import { clearPacers } from "./stream-pacer";

function collectInlineTypes(inlines: readonly TextViewInline[], out: string[] = []): string[] {
  for (const node of inlines) {
    out.push(node.type);
    if ("content" in node && Array.isArray(node.content)) {
      collectInlineTypes(node.content, out);
    }
  }
  return out;
}

function collectBlockInlineTypes(blocks: readonly TextViewBlock[]): string[] {
  const types: string[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph" || block.type === "heading") {
      collectInlineTypes(block.content, types);
    } else if (block.type === "list") {
      for (const item of block.items) types.push(...collectBlockInlineTypes(item.children));
    } else if (block.type === "blockquote") {
      types.push(...collectBlockInlineTypes(block.children));
    } else if (block.type === "table") {
      for (const cell of block.head) collectInlineTypes(cell.content, types);
      for (const row of block.rows ?? []) {
        for (const cell of row) collectInlineTypes(cell.content, types);
      }
    }
  }
  return types;
}

function blockPlainText(block: TextViewBlock): string {
  if (block.type === "paragraph" || block.type === "heading") return flatInlineText(block.content);
  if (block.type === "list") return block.items.map((item) => item.children.map(blockPlainText).join("\n")).join("\n");
  if (block.type === "blockquote") return block.children.map(blockPlainText).join("\n");
  return "";
}

test("nsh 0.9.0 parses lone single tildes literally across markdown contexts", () => {
  const cases = [
    "latency ~100ms, ~50–70%, and ~/path",
    "```ts\nconst range = '48~64';\nconst home = '~/code';\n```",
    "~~~js\nconst a = 48~64;\nconst b = ~/docs;\n~~~",
    "Check `48~64` and `~/foo` and ``a~b ` c~d`` in prose.",
    "Inline math $a ~ b$ and display math:\n$$\na ~ b + c ~ d\n$$",
    "LaTeX \\(a ~ b\\) and \\[x ~ y\\] stay literal.",
    "[site](https://example.com/~user/a~b) and ![pic](https://cdn.example.com/~img/1~2.png)",
    "<https://example.com/~user/a~b> and <a href=\"https://example.com/~user\">link</a>",
    "Visit https://example.com/~user/a~b or http://localhost:8080/~dev/1~2 and www.example.com/~home.",
    "[ref]: https://example.com/~user/a~b \"title\"",
    "<span>48~64 and 80~150</span> <kbd>48~64</kbd>",
  ];
  for (const markdown of cases) {
    const doc = TextView.parse(markdown, { streaming: false });
    expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
  }
});

test("exact user regression: numeric ranges and bold formatting survive TextView.parse", () => {
  const md = "- **单路生成速度 (Decode)**：在 48~64 卡 + 400G IB 互联下，单并发输出速度可以轻松做到 **80~150+ tok/s**。";
  const doc = TextView.parse(md, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");

  const list = doc.blocks[0];
  expect(list.type).toBe("list");
  if (list.type !== "list") return;
  const para = list.items[0].children[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;

  const flat = flatInlineText(para.content);
  expect(flat).toContain("48~64");
  expect(flat).toContain("80~150+ tok/s");
  expect(flat).not.toContain("\\");
  expect(flat).not.toContain("**");

  const strongTexts = para.content
    .filter((n): n is Extract<TextViewInline, { content: TextViewInline[] }> => n.type === "strong")
    .map((n) => flatInlineText(n.content));
  expect(strongTexts).toEqual(["单路生成速度 (Decode)", "80~150+ tok/s"]);

  // Verify proseRows (settled) and pipBubbleRows both preserve literal ranges and clean copyText
  clearProseState();
  const rows = proseRows({ id: "reg-1", text: md, streaming: false });
  expect(rows).toHaveLength(1);
  expect(collectBlockInlineTypes([rows[0].block!])).not.toContain("strikethrough");
  expect(blockPlainText(rows[0].block!)).toContain("48~64");
  expect(blockPlainText(rows[0].block!)).toContain("80~150+ tok/s");

  const bubbles = pipBubbleRows({ id: "pip-reg-1", text: md });
  expect(bubbles).toHaveLength(1);
  expect(collectBlockInlineTypes(bubbles[0].blocks)).not.toContain("strikethrough");
  expect(bubbles[0].copyText).toContain("48~64");
  expect(bubbles[0].copyText).toContain("80~150+ tok/s");
  expect(bubbles[0].copyText).not.toContain("\\");
});

test("Prefill 8~9 paired with an earlier single '~' in the same paragraph", () => {
  const md = "前面用了 ~4 张卡做试验；Prefill，8~9 台节点专职做大专家并行 (EP) 的 Decode，把延迟和吞吐同时拉满。";
  const doc = TextView.parse(md, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const flat = flatInlineText(para.content);
  expect(flat).toBe(md);
  expect(flat).toContain("~4");
  expect(flat).toContain("8~9");
});

test("home paths in prose render literally without strikethrough or backslashes", () => {
  const md = "检查 ~/code 和 ~/docs 目录，顺便看下 ~/.config/pipi.json。";
  const doc = TextView.parse(md, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const flat = flatInlineText(para.content);
  expect(flat).toBe(md);
  expect(flat).not.toContain("\\");
});

test("valid double-tilde GFM strikethrough continues working", () => {
  const md = "这是 ~~删除内容~~ 正常，还有 ~~deleted~~ 和 ~~48~64~~。";
  const doc = TextView.parse(md, { streaming: false });
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const strikes = para.content
    .filter((n): n is Extract<TextViewInline, { content: TextViewInline[] }> => n.type === "strikethrough")
    .map((n) => flatInlineText(n.content));
  expect(strikes).toEqual(["删除内容", "deleted", "48~64"]);
});

test("mixed URLs/code/math with prose ranges keep both literal tildes and link targets", () => {
  const md = "Check [48~64 docs](https://example.com/~user/a~b), `$a~b$` and $x ~ y$ for 8~9 nodes at https://example.com/~admin.";
  const doc = TextView.parse(md, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const links = para.content.filter((n): n is Extract<TextViewInline, { type: "link" }> => n.type === "link");
  expect(links.map((l) => l.url)).toEqual(["https://example.com/~user/a~b", "https://example.com/~admin"]);
  expect(flatInlineText(links[0].content)).toBe("48~64 docs");
});

test("prices and shell variables with '~' are not misclassified as math or strikethrough", () => {
  const md = "Budget $100 ~ $200 and path $HOME/a ~ $HOME/b with 48~64.";
  const doc = TextView.parse(md, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
});

test("streaming incremental frames never flash strikethrough on 48~64 ... **80~150+ tok/s** and still mend ~~正在删除", () => {
  const full = "在 48~64 卡 + 400G IB 互联下，单并发输出速度可以轻松做到 **80~150+ tok/s**。";
  clearProseState();
  clearPacers();
  for (let len = 1; len <= full.length; len++) {
    const partial = full.slice(0, len);
    const mended = mendStreamingMarkdown(partial).source;
    const parsed = TextView.parse(mended, { streaming: true });
    expect(collectBlockInlineTypes(parsed.blocks)).not.toContain("strikethrough");
    const rows = proseRows({ id: "stream-range", text: partial, streaming: true });
    const rowTypes = collectBlockInlineTypes(rows.filter((r) => r.block).map((r) => r.block!));
    expect(rowTypes).not.toContain("strikethrough");
    const txt = rows.filter((r) => r.block).map((r) => blockPlainText(r.block!)).join("");
    expect(txt).not.toContain("\\");
  }

  // Streaming double-tilde strikethrough still mends cleanly from the first character inside `~~`
  const strikeFull = "这是 ~~正在删除~~ 正常";
  const prefixIdx = strikeFull.indexOf("正在删除") + 1;
  for (let len = prefixIdx; len <= strikeFull.length; len++) {
    const partial = strikeFull.slice(0, len);
    const mended = mendStreamingMarkdown(partial).source;
    const parsed = TextView.parse(mended, { streaming: true });
    expect(collectBlockInlineTypes(parsed.blocks)).toContain("strikethrough");
  }

  // nsh 0.9.0 needs no backslash injection: single tilde stays literal while `~~` is closed for stable display.
  expect(mendStreamingMarkdown("48~64").source).toBe("48~64");
  expect(closeHangingInline("~~48~64")).toBe("~~48~64~~");
  expect(mendStreamingMarkdown("~~48~64").source).toBe("~~48~64~~");
});

test("TextView.parse preserves HTML inline tags, indented code blocks, details blocks, and streaming math", () => {
  const latexDoc = TextView.parse("LaTeX \\(a ~ b\\) and \\[x ~ y\\] and \\[x_1 ~ y_2\\]", { streaming: false });
  expect(collectBlockInlineTypes(latexDoc.blocks)).toEqual(["text", "math", "text", "math", "text", "math"]);

  const spanDoc = TextView.parse("<span>48~64 and 80~150</span>", { streaming: false });
  expect(collectBlockInlineTypes(spanDoc.blocks)).toEqual(["text"]);
  expect(blockPlainText(spanDoc.blocks[0])).toBe("48~64 and 80~150");

  const kbdDoc = TextView.parse("<kbd>48~64</kbd> and <kbd>80~150</kbd>", { streaming: false });
  expect(collectBlockInlineTypes(kbdDoc.blocks)).toEqual(["keyboard", "text", "keyboard"]);
  expect(blockPlainText(kbdDoc.blocks[0])).toBe("48~64 and 80~150");

  const detailsDoc = TextView.parse("<details>\n<summary>48~64</summary>\n\n48~64 and 80~150\n\n</details>", { streaming: false });
  expect(detailsDoc.blocks[0].type).toBe("details");
  if (detailsDoc.blocks[0].type === "details") {
    expect(flatInlineText(detailsDoc.blocks[0].summary)).toBe("48~64");
    expect(collectBlockInlineTypes(detailsDoc.blocks[0].children)).not.toContain("strikethrough");
    expect(blockPlainText(detailsDoc.blocks[0].children[0])).toBe("48~64 and 80~150");
  }

  const indentCodeDoc = TextView.parse("para\n\n    48~64\n    80~150", { streaming: false });
  expect(indentCodeDoc.blocks[1].type).toBe("codeBlock");

  const listIndentDoc = TextView.parse("- item\n\n    48~64 and 80~150", { streaming: false });
  expect(collectBlockInlineTypes(listIndentDoc.blocks)).not.toContain("strikethrough");
  expect(blockPlainText(listIndentDoc.blocks[0])).toContain("48~64 and 80~150");

  // Streaming unclosed math is preserved without backslash injection
  expect(mendStreamingMarkdown("$a ~ b").source).toBe("$a ~ b");
  expect(mendStreamingMarkdown("$$\na ~ b").source).toBe("$$\na ~ b");
});

test("streaming nested list fences close with their container indentation instead of inline-mending code", () => {
  for (const fence of ["```", "~~~"]) {
    const source = `- item\n    ${fence}ts\n    const x = **not emphasis`;
    const mended = mendStreamingMarkdown(source);
    expect(mended.hasOpenFence).toBe(true);
    expect(mended.source).toBe(`- item\n    ${fence}ts\n    const x = **not emphasis\n    ${fence}`);
    const doc = TextView.parse(mended.source, { streaming: true });
    expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strong");
  }
});

test("streaming fences opening on the same line as a list marker are not inline-mended", () => {
  const partial = "- ```ts\n  const x=1";
  const mended = mendStreamingMarkdown(partial);
  expect(mended.hasOpenFence).toBe(true);
  expect(mended.source).toBe("- ```ts\n  const x=1\n  ```");
});

test("streaming indented code containing backticks is never inline-mended", () => {
  for (const partial of [
    "para\n\n    ```ts\n    const x=1",
    "- item\n\n      ```ts\n      const x=1",
  ]) {
    expect(mendStreamingMarkdown(partial).source).toBe(partial);
  }
});
