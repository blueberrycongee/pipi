import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import { clearProseState, proseRows } from "../views/Prose";
import { mendStreamingMarkdown } from "./mend";
import { clearPacers } from "./stream-pacer";

/**
 * Regression guards for the incremental streaming-prose anchor (Wave 1, W1.2):
 * a reply rendered delta by delta must show exactly the blocks a single-shot
 * streaming parse of the same text shows, and getting there may not re-parse
 * the settled prefix on every frame.
 */

const para = (i: number) => `Paragraph ${i} with **bold** and \`code\` and some filler words to make it longer than a few dozen characters, ok.`;
const big = (unit: (i: number) => string, n = 12) => Array.from({ length: n }, (_, i) => unit(i)).join("");

const FIXTURES: Record<string, string> = {
  paras: big((i) => `${para(i)}\n\n`),
  looseList: big((i) => `- item ${i} ${para(i)}\n\n`),
  quotes: big((i) => `> quote ${para(i)}\n\n`),
  lazyQuote: big((i) => `> quote ${i}\nlazy ${para(i)}\n\n`),
  fences: big((i) => `${para(i)}\n\n\`\`\`ts\nconst x${i} = 1;\n\n\nconst y = 2;\n\`\`\`\n\n`),
  setext: big((i) => `Title ${i}\n\n===\n\n${para(i)}\n\n`),
  tables: big((i) => `| a | b |\n|---|---|\n| ${i} | x |\n\n${para(i)}\n\n`),
  html: big((i) => `<div>\n\nblock ${i}\n\n</div>\n\n${para(i)}\n\n`),
  crlf: big((i) => `${para(i)}\r\n\r\n- a\r\n- b\r\n\r\n`),
  cjk: big((i) => `第${i}段：这是一个很长的中文段落，包含**加粗**和\`代码\`，用于测试增量解析。\n\n`),
  indentedCode: big((i) => `${para(i)}\n\n    code ${i}\n\n    more\n\n`),
  footnote: big((i) => `${para(i)}[^${i}]\n\n[^${i}]: note ${i}\n\n`),
  dupHeadings: big((i) => `## Result\n\n${para(i)}\n\n### Result\n\n`),
  htmlComment: big((i) => `${para(i)}\n\n<!--\n\nhidden ${i}\n\n-->\n\n`),
  pre: big((i) => `<pre>\n\nline ${i}\n\nmore\n\n</pre>\n\n${para(i)}\n\n`),
  math: big((i) => `${para(i)}\n\n$$\n\nx_${i}^2\n\n$$\n\n`),
  details: big((i) => `<details>\n<summary>S ${i}</summary>\n\n${para(i)}\n\n</details>\n\n`),
  alerts: big((i) => `> [!NOTE]\n> note ${para(i)}\n\n`),
  nestedTicks: big((i) => `${para(i)}\n\n\`\`\`\`md\n\`\`\`ts\nx\n\`\`\`\n\n\n\`\`\`\`\n\n`),
  tildeFence: big((i) => `~~~\n${para(i)}\n\n\n~~~\n\n`),
  emphasis: big((i) => `*it ${i}* and _under_ **bo\n\nld** ~~st~~ ${para(i)}\n\n`),
  mixedLists: big((i) => `- a ${i}\n- b\n\n  continued ${para(i)}\n\n1. one\n2. two\n\n`),
  indentFence: big((i) => `   \`\`\`\n  code ${i}\n\n   \`\`\`\n\n${para(i)}\n\n`),
  tableLoose: big((i) => `| h |\n|---|\n| ${i} |\n| ${para(i)} |\n\n`),
  lazyTables: big((i) => `- intro ${i}\n| a | b |\n|---|---|\n| ${i} | x |\n\n`),
  lazyQuoteTables: big((i) => `> intro ${i}\n| a | b |\n|---|---|\n| ${i} | x |\n\n`),
};

/** Heading anchors number against earlier headings, so a tail parsed alone restarts the count. */
const stripAnchors = (key: string, value: unknown) => (key === "anchor" ? undefined : value);

test("streamed proseRows blocks equal a single-shot streaming parse, frame for frame", () => {
  for (const [name, doc] of Object.entries(FIXTURES)) {
    clearProseState();
    clearPacers();
    const id = `eq-${name}`;
    let checked = 0;
    // Deltas of 8 chars stay under the pacer's immediate-show threshold, so the
    // frames here read the text itself, not the pacing window over it.
    for (let len = 8; len <= doc.length + 7; len += 8) {
      const text = doc.slice(0, Math.min(len, doc.length));
      const rows = proseRows({ id, text, streaming: true });
      const got = JSON.stringify(rows.filter((r) => r.block).map((r) => r.block), stripAnchors);
      const want = JSON.stringify(TextView.parse(mendStreamingMarkdown(text).source, { streaming: true }).blocks, stripAnchors);
      checked++;
      if (got !== want) throw new Error(`${name}@${text.length}: streamed blocks diverged from single-shot parse`);
    }
    expect(checked).toBeGreaterThan(10);
  }
});

test("incremental anchor never re-parses the settled prefix", () => {
  const blocks = [
    "## Section Heading — Performance Analysis\n\n",
    "We inspected the **reactive signal graph** and found an *O(N^2)* pattern in `store/app.ts` where [the daemon session index](https://example.com/docs/index) rebuilds on every push.\n\n",
    "- First item with `inline_code_var` and **bold emphasis** plus path `/Users/dev/project/src/file_name.ts`\n- Second item discussing `$HOME/bin` and `2*3 = 6` plus ~~deprecated~~ markers\n- Third item with nested details and numbers 1, 2, 3\n\n",
    "```typescript\nfunction fastPath(rows: readonly Row[], dirtyAt: number): number {\n  let sum = 0;\n  for (let i = dirtyAt; i < rows.length; i++) sum += rows[i].id.length;\n  return sum;\n}\n```\n\n",
    "| Metric | Current (ms) | Target (ms) | Speedup |\n| --- | ---: | ---: | ---: |\n| Boot | 420.5 | 18.2 | 23x |\n| Stream | 94.1 | 0.8 | 117x |\n\n",
  ];
  let doc = "";
  for (let i = 0; doc.length < 100_000; i++) doc += blocks[i % blocks.length];

  const realParse = TextView.parse.bind(TextView);
  let bytes = 0;
  let settledBytes = 0;
  (TextView as { parse: typeof TextView.parse }).parse = ((md: string, opts?: unknown) => {
    bytes += md.length;
    if (!(opts as { streaming?: boolean } | undefined)?.streaming) settledBytes += md.length;
    return realParse(md, opts as never);
  }) as typeof TextView.parse;
  try {
    clearProseState();
    clearPacers();
    for (let len = 400; len <= doc.length; len += 400) {
      clearPacers();
      proseRows({ id: "perf-volume", text: doc.slice(0, len), streaming: true });
    }
  } finally {
    (TextView as { parse: typeof TextView.parse }).parse = realParse;
  }
  // The old anchor re-parsed the whole prefix once it crossed 1200 chars:
  // quadratic in doc size (≈12 MB for 100 KB). The live tail window keeps a
  // bounded re-parse, and each settled region is parsed exactly once.
  expect(bytes).toBeLessThan(doc.length * 8);
  expect(settledBytes).toBeLessThan(doc.length * 2);
});
