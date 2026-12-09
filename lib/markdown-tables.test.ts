import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import type { TextViewBlock } from "nsh/base";
import { mendStreamingMarkdown, mendTableBlockBoundaries } from "./mend";

const TABLE = "| 模块 | 工作内容 | 产物 | 状态 |\n| --- | --- | --- | --- |\n| 网页 | 提取正文 | `web` | 待处理 |\n| 表格 | 读取工作簿 | `sheet` | 待处理 |";
const ISSUE_SAMPLE = `### 分工\n\n以下是本次任务的分工。\n\n${TABLE}`;

function blocksOf(markdown: string, streaming = false): TextViewBlock[] {
  const source = streaming ? mendStreamingMarkdown(markdown).source : mendTableBlockBoundaries(markdown);
  return TextView.parse(source, { streaming }).blocks;
}

function tablesOf(markdown: string, streaming = false) {
  return blocksOf(markdown, streaming).filter((block) => block.type === "table");
}

function tableInBlocks(blocks: readonly TextViewBlock[]): Extract<TextViewBlock, { type: "table" }> | undefined {
  for (const block of blocks) {
    if (block.type === "table") return block;
    if (block.type === "blockquote") {
      const found = tableInBlocks(block.children);
      if (found) return found;
    } else if (block.type === "list") {
      for (const item of block.items) {
        const found = tableInBlocks(item.children);
        if (found) return found;
      }
    }
  }
  return undefined;
}

test("the exact public issue sample already parses as a GFM table", () => {
  expect(mendTableBlockBoundaries(ISSUE_SAMPLE)).toBe(ISSUE_SAMPLE);
  const table = tablesOf(ISSUE_SAMPLE)[0];
  expect(table).toBeDefined();
  expect(table.head.length).toBe(4);
  expect(table.rows?.length).toBe(2);
  expect(table.rows?.[0][2].content[0]).toMatchObject({ type: "code", code: "web" });
  expect(table.rows?.[1][2].content[0]).toMatchObject({ type: "code", code: "sheet" });
});

test("a valid table immediately after a bullet paragraph is lifted out of the lazy continuation", () => {
  const markdown = `- 以下是本次任务的分工。\n${TABLE}`;
  expect(mendTableBlockBoundaries(markdown)).toBe(`- 以下是本次任务的分工。\n\n${TABLE}`);
  const table = tablesOf(markdown)[0];
  expect(table).toBeDefined();
  expect(table.head.length).toBe(4);
  expect(table.rows?.length).toBe(2);
});

test("a valid table immediately after a quote paragraph is lifted out of the lazy continuation", () => {
  const markdown = `> 以下是本次任务的分工。\n${TABLE}`;
  expect(mendTableBlockBoundaries(markdown)).toBe(`> 以下是本次任务的分工。\n\n${TABLE}`);
  expect(tablesOf(markdown)[0]).toBeDefined();
});

test("an under-indented valid table after an ordered-list paragraph renders as a table", () => {
  const indented = TABLE.replace(/\n/g, "\n  ");
  const markdown = `1. 以下是本次任务的分工。\n  ${indented}`;
  expect(mendTableBlockBoundaries(markdown)).toContain("\n\n  | 模块 |");
  expect(tablesOf(markdown)[0]).toBeDefined();
});

test("a valid table after a plain paragraph needs no source rewrite", () => {
  const markdown = `以下是本次任务的分工。\n${TABLE}`;
  expect(mendTableBlockBoundaries(markdown)).toBe(markdown);
  expect(tablesOf(markdown)[0]).toBeDefined();
});

test("tables without outer pipes and with alignment markers are recognized after a lazy list line", () => {
  const markdown = "- 分工\n模块 | 工作内容\n:--- | ---:\n网页 | 提取正文";
  expect(mendTableBlockBoundaries(markdown)).toBe("- 分工\n\n模块 | 工作内容\n:--- | ---:\n网页 | 提取正文");
  expect(tablesOf(markdown)[0]).toBeDefined();
});

test("escaped pipes in a header do not count as column separators", () => {
  const markdown = "- 分工\n| a \\| b | c |\n| --- | --- |\n| 1 | 2 |";
  expect(tablesOf(markdown)[0]?.head.length).toBe(2);
});

test("ordinary pipe prose, column mismatches and thematic-looking lines are never rewritten", () => {
  for (const markdown of [
    "a | b\nnot a delimiter\n1 | 2",
    "- note\n| a | b |\n| --- |\n| 1 |",
    "- note\n| a | b |\n| --- | --- | --- |\n| 1 | 2 |",
    "use a | b or c\n---",
  ]) {
    expect(mendTableBlockBoundaries(markdown)).toBe(markdown);
  }
});

test("table-shaped text inside fenced and indented code is never rewritten", () => {
  const fenced = `- x\n  \`\`\`md\n  ${TABLE.replace(/\n/g, "\n  ")}\n  \`\`\``;
  const indented = `- x\n\n    ${TABLE.replace(/\n/g, "\n    ")}`;
  expect(mendTableBlockBoundaries(fenced)).toBe(fenced);
  expect(mendTableBlockBoundaries(indented)).toBe(indented);
  expect(tablesOf(fenced).length).toBe(0);
  expect(tablesOf(indented).length).toBe(0);
});

test("table-shaped lines inside a multiline inline code span are never rewritten", () => {
  const markdown = `- \`code start\n${TABLE}\nend\``;
  expect(mendTableBlockBoundaries(markdown)).toBe(markdown);
});

test("table-shaped lines inside a multiline quoted inline code span are never rewritten", () => {
  const markdown = `> \`code start
> still code
${TABLE}
end\``;
  expect(mendTableBlockBoundaries(markdown)).toBe(markdown);
});

test("CRLF lazy table continuations receive a CRLF boundary", () => {
  const markdown = `- 分工\r\n${TABLE.replace(/\n/g, "\r\n")}`;
  expect(mendTableBlockBoundaries(markdown)).toContain("- 分工\r\n\r\n| 模块 |");
  expect(tablesOf(markdown)[0]).toBeDefined();
});

test("settled table normalization does not split adjacent table rows conservatively", () => {
  const markdown = "- note\n| a | b |\n| --- | --- |\n| 1 | 2 |\n| c | d |\n| --- | --- |\n| 3 | 4 |";
  const mended = mendTableBlockBoundaries(markdown);
  expect((mended.match(/\n\n/g) ?? []).length).toBe(1);
});

test("streaming display parsing mends a lazy table without touching the settled source contract", () => {
  const markdown = `- 以下是本次任务的分工。\n${TABLE}`;
  const table = tablesOf(markdown, true)[0];
  expect(table).toBeDefined();
  expect(table.rows?.[0][2].content[0]).toMatchObject({ type: "code", code: "web" });
});

test("properly nested list and quote tables keep their container structure", () => {
  const nestedList = `- 分工\n  ${TABLE.replace(/\n/g, "\n  ")}`;
  const nestedQuote = `> 分工\n> ${TABLE.replace(/\n/g, "\n> ")}`;
  expect(tableInBlocks(blocksOf(nestedList))).toBeDefined();
  expect(tableInBlocks(blocksOf(nestedQuote))).toBeDefined();
});
