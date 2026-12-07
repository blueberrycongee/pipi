import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import type { TextViewBlock, TextViewInline } from "nsh/base";
import { closeHangingInline, escapeSingleTildes, mendStreamingMarkdown } from "./mend";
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

test("escapeSingleTildes fast-paths strings without '~' with zero allocation", () => {
  const plain = "Normal **bold** and `code` and $a + b$ without tilde.";
  expect(escapeSingleTildes(plain)).toBe(plain);
  expect(escapeSingleTildes("")).toBe("");
});

test("exact user regression: numeric ranges and bold formatting survive TextView.parse", () => {
  const md = "- **单路生成速度 (Decode)**：在 48~64 卡 + 400G IB 互联下，单并发输出速度可以轻松做到 **80~150+ tok/s**。";
  const mended = escapeSingleTildes(md);
  expect(mended).toBe("- **单路生成速度 (Decode)**：在 48\\~64 卡 + 400G IB 互联下，单并发输出速度可以轻松做到 **80\\~150+ tok/s**。");

  const doc = TextView.parse(mended, { streaming: false });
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
  const doc = TextView.parse(escapeSingleTildes(md), { streaming: false });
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
  const doc = TextView.parse(escapeSingleTildes(md), { streaming: false });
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
  const escaped = escapeSingleTildes(md);
  expect(escaped).toBe("这是 ~~删除内容~~ 正常，还有 ~~deleted~~ 和 ~~48\\~64~~。");

  const doc = TextView.parse(escaped, { streaming: false });
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const strikes = para.content
    .filter((n): n is Extract<TextViewInline, { content: TextViewInline[] }> => n.type === "strikethrough")
    .map((n) => flatInlineText(n.content));
  expect(strikes).toEqual(["删除内容", "deleted", "48~64"]);
});

test("fenced code blocks, inline code spans, math, URLs, ref defs, and escapes stay untouched", () => {
  const cases = [
    // Fenced code blocks (backtick & tilde, including 4-tilde and blockquote-nested)
    "```ts\nconst range = '48~64';\nconst home = '~/code';\n```",
    "~~~js\nconst a = 48~64;\nconst b = ~/docs;\n~~~",
    "~~~~md\n~~~\n48~64\n~~~\n~~~~",
    "> ```sh\n> ls ~/code # 48~64\n> ```",
    "- item:\n\n    ```ts\n    const r = '48~64';\n    ```",
    // Inline code spans (single and multi-backtick)
    "Check `48~64` and `~/foo` and ``a~b ` c~d`` in prose.",
    // TeX math spans ($...$, $$...$$, \(...\), \[...\])
    "Inline math $a ~ b$ and $X ~ Y$ stay literal.",
    "Display math:\n$$\na ~ b + c ~ d\n$$",
    "LaTeX \\(a ~ b\\) and \\[x ~ y\\] stay untouched.",
    // Links, images, autolinks, bare URLs, reference definitions
    "[site](https://example.com/~user/a~b) and ![pic](https://cdn.example.com/~img/1~2.png)",
    "<https://example.com/~user/a~b> and <a href=\"https://example.com/~user\">link</a>",
    "Visit https://example.com/~user/a~b or http://localhost:8080/~dev/1~2 and www.example.com/~home.",
    "地址：https://example.com/~user/path，请查看。",
    "[ref]: https://example.com/~user/a~b \"title\"",
    // Already-escaped tildes and escaped backslashes
    "Already escaped \\~ stays \\~; escaped backslash \\\\~ gets escaped",
  ];

  for (const input of cases.slice(0, -1)) {
    expect(escapeSingleTildes(input)).toBe(input);
  }
  const escaped = escapeSingleTildes(cases[cases.length - 1]);
  expect(escaped).toBe("Already escaped \\~ stays \\~; escaped backslash \\\\\\~ gets escaped");
  const parsedEscapes = TextView.parse(escaped, { streaming: false });
  expect(collectBlockInlineTypes(parsedEscapes.blocks)).not.toContain("strikethrough");
  expect(blockPlainText(parsedEscapes.blocks[0])).toBe("Already escaped ~ stays ~; escaped backslash \\~ gets escaped");
});

test("mixed URLs/code/math with prose ranges only escape prose tildes", () => {
  const md = "Check [48~64 docs](https://example.com/~user/a~b), `$a~b$` and $x ~ y$ for 8~9 nodes at https://example.com/~admin.";
  const escaped = escapeSingleTildes(md);
  expect(escaped).toBe(
    "Check [48\\~64 docs](https://example.com/~user/a~b), `$a~b$` and $x ~ y$ for 8\\~9 nodes at https://example.com/~admin.",
  );

  const doc = TextView.parse(escaped, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
  const para = doc.blocks[0];
  expect(para.type).toBe("paragraph");
  if (para.type !== "paragraph") return;
  const links = para.content.filter((n): n is Extract<TextViewInline, { type: "link" }> => n.type === "link");
  expect(links.map((l) => l.url)).toEqual(["https://example.com/~user/a~b", "https://example.com/~admin"]);
  expect(flatInlineText(links[0].content)).toBe("48~64 docs");
});

test("prices and shell variables with '~' are not misclassified as math", () => {
  const md = "Budget $100 ~ $200 and path $HOME/a ~ $HOME/b with 48~64.";
  const escaped = escapeSingleTildes(md);
  expect(escaped).toBe("Budget $100 \\~ $200 and path $HOME/a \\~ $HOME/b with 48\\~64.");
  const doc = TextView.parse(escaped, { streaming: false });
  expect(collectBlockInlineTypes(doc.blocks)).not.toContain("strikethrough");
});

test("unclosed backticks or dollars do not suppress escaping later single tildes", () => {
  const unclosedTick = "Stray ` backtick before 48~64 and 80~150.";
  expect(escapeSingleTildes(unclosedTick)).toBe("Stray ` backtick before 48\\~64 and 80\\~150.");

  const unclosedDollar = "Stray $x before 48~64 and 80~150.";
  expect(escapeSingleTildes(unclosedDollar)).toBe("Stray $x before 48\\~64 and 80\\~150.");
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

  // Single tilde inside streaming double-tilde (`~~48~64`) closes `~~` properly without breaking
  expect(closeHangingInline("~~48~64")).toBe("~~48~64~~");
  expect(mendStreamingMarkdown("~~48~64").source).toBe("~~48\\~64~~");
});

test("TextView.parse preserves HTML inline tags, indented code blocks, details blocks, and streaming math", () => {
  const latexDoc = TextView.parse(escapeSingleTildes("LaTeX \\(a ~ b\\) and \\[x ~ y\\] and \\[x_1 ~ y_2\\]"), { streaming: false });
  expect(collectBlockInlineTypes(latexDoc.blocks)).toEqual(["text", "math", "text", "math", "text", "math"]);

  const spanMd = "<span>48~64 and 80~150</span>";
  expect(escapeSingleTildes(spanMd)).toBe(spanMd);
  const spanDoc = TextView.parse(escapeSingleTildes(spanMd), { streaming: false });
  expect(collectBlockInlineTypes(spanDoc.blocks)).toEqual(["text"]);
  expect(blockPlainText(spanDoc.blocks[0])).toBe("48~64 and 80~150");

  const kbdMd = "<kbd>48~64</kbd> and <kbd>80~150</kbd>";
  expect(escapeSingleTildes(kbdMd)).toBe(kbdMd);
  const kbdDoc = TextView.parse(escapeSingleTildes(kbdMd), { streaming: false });
  expect(collectBlockInlineTypes(kbdDoc.blocks)).toEqual(["keyboard", "text", "keyboard"]);
  expect(blockPlainText(kbdDoc.blocks[0])).toBe("48~64 and 80~150");

  const detailsMd = "<details>\n<summary>48~64</summary>\n\n48~64 and 80~150\n\n</details>";
  expect(escapeSingleTildes(detailsMd)).toBe("<details>\n<summary>48~64</summary>\n\n48\\~64 and 80\\~150\n\n</details>");
  const detailsDoc = TextView.parse(escapeSingleTildes(detailsMd), { streaming: false });
  expect(detailsDoc.blocks[0].type).toBe("details");
  if (detailsDoc.blocks[0].type === "details") {
    expect(flatInlineText(detailsDoc.blocks[0].summary)).toBe("48~64");
    expect(collectBlockInlineTypes(detailsDoc.blocks[0].children)).not.toContain("strikethrough");
    expect(blockPlainText(detailsDoc.blocks[0].children[0])).toBe("48~64 and 80~150");
  }

  const indentCodeMd = "para\n\n    48~64\n    80~150";
  expect(escapeSingleTildes(indentCodeMd)).toBe(indentCodeMd);
  const indentCodeDoc = TextView.parse(escapeSingleTildes(indentCodeMd), { streaming: false });
  expect(indentCodeDoc.blocks[1].type).toBe("codeBlock");

  const listIndentMd = "- item\n\n    48~64 and 80~150";
  expect(escapeSingleTildes(listIndentMd)).toBe("- item\n\n    48\\~64 and 80\\~150");
  const listIndentDoc = TextView.parse(escapeSingleTildes(listIndentMd), { streaming: false });
  expect(collectBlockInlineTypes(listIndentDoc.blocks)).not.toContain("strikethrough");
  expect(blockPlainText(listIndentDoc.blocks[0])).toContain("48~64 and 80~150");

  // Streaming unclosed math is preserved without backslash injection
  expect(mendStreamingMarkdown("$a ~ b").source).toBe("$a ~ b");
  expect(mendStreamingMarkdown("$$\na ~ b").source).toBe("$$\na ~ b");
});
