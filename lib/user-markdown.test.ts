// Safe lightweight user-bubble Markdown parser unit tests.
//
//   nsh test lib/user-markdown.test.ts
import { expect, test } from "nsh/test";
import {
  hasUserMarkdown,
  isSafeUserLinkUrl,
  parseUserMarkdown,
  userMarkdownExtraFoldLines,
  type UserMdBlock,
  type UserMdInline,
} from "./user-markdown";

test("fast path returns false for ordinary chat and non-subset syntax", () => {
  expect(hasUserMarkdown("")).toBe(false);
  expect(hasUserMarkdown("Hello, how are you?")).toBe(false);
  expect(hasUserMarkdown("今天下午三点开会，记得带设计稿。")).toBe(false);
  // Single underscore / double underscore / single asterisk are disabled
  expect(hasUserMarkdown("foo_bar_baz")).toBe(false);
  expect(hasUserMarkdown("__dirname__ and _italic_")).toBe(false);
  expect(hasUserMarkdown("a * b * c")).toBe(false);
  expect(hasUserMarkdown("*italic*")).toBe(false);
  // Bash `#` comments and headings are disabled
  expect(hasUserMarkdown("# bash comment\n## not a heading\necho hi")).toBe(false);
  // Raw HTML, tables, blockquotes, 4-space indented code are disabled
  expect(hasUserMarkdown("<b>raw html</b> <script>alert(1)</script>")).toBe(false);
  expect(hasUserMarkdown("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(false);
  expect(hasUserMarkdown("> quoted line")).toBe(false);
  expect(hasUserMarkdown("    indented log line\n    another indented line")).toBe(false);
});

test("glob patterns and word-flanked double asterisks do not trigger fake bold", () => {
  expect(hasUserMarkdown("src/**/*.ts")).toBe(false);
  expect(hasUserMarkdown("packages/**/src/**/*.tsx")).toBe(false);
  expect(hasUserMarkdown("**/*.ts and **/*.tsx")).toBe(false);
  expect(hasUserMarkdown("foo**bar**baz")).toBe(false);
  expect(hasUserMarkdown("2 ** 3 ** 4")).toBe(false);
  expect(hasUserMarkdown("** spaced **")).toBe(false);
  expect(hasUserMarkdown("foo~~bar~~baz")).toBe(false);
  expect(hasUserMarkdown("~~ spaced ~~")).toBe(false);

  // Genuine bold & strikethrough work (including CJK and explicit bolded glob)
  expect(hasUserMarkdown("请看 **重点** 内容")).toBe(true);
  expect(hasUserMarkdown("请看**重点**内容")).toBe(true);
  expect(hasUserMarkdown("删除 ~~旧方案~~ 改用新方案")).toBe(true);
  const boldGlob = parseUserMarkdown("匹配 **src/**/*.ts** 路径");
  expect(boldGlob.hasRichNodes).toBe(true);
  expect(boldGlob.blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "匹配 " },
        { type: "strong", inlines: [{ type: "text", text: "src/**/*.ts" }] },
        { type: "text", text: " 路径" },
      ],
    },
  ]);
});

test("git diff snippets do not trigger fake unordered lists, and bounded ordered lists ignore version/year numbers", () => {
  const fullDiff = [
    "--- a/views/Rows.tsx",
    "+++ b/views/Rows.tsx",
    "@@ -10,2 +10,2 @@",
    "- const a = 1;",
    "+ const a = 2;",
  ].join("\n");
  expect(hasUserMarkdown(fullDiff)).toBe(false);

  const bareDiff = "- old line\n+ new line";
  expect(hasUserMarkdown(bareDiff)).toBe(false);

  // Numbers that must never trigger ordered lists
  expect(hasUserMarkdown("1.5")).toBe(false);
  expect(hasUserMarkdown("v1.2 released")).toBe(false);
  expect(hasUserMarkdown("2026. 计划清单")).toBe(false);
  expect(hasUserMarkdown("1000. too many digits")).toBe(false);

  // Real lists work cleanly
  const ul = parseUserMarkdown("- First item\n- Second `item`");
  expect(ul.hasRichNodes).toBe(true);
  expect(ul.blocks).toEqual([
    {
      type: "list",
      ordered: false,
      items: [
        { marker: "•", inlines: [{ type: "text", text: "First item" }] },
        {
          marker: "•",
          inlines: [
            { type: "text", text: "Second " },
            { type: "inlineCode", code: "item" },
          ],
        },
      ],
    },
  ]);

  const ol = parseUserMarkdown("1. Check `views/Rows.tsx`\n2. Run tests");
  expect(ol.hasRichNodes).toBe(true);
  expect(ol.blocks[0]).toEqual({
    type: "list",
    ordered: true,
    items: [
      {
        marker: "1.",
        inlines: [
          { type: "text", text: "Check " },
          { type: "inlineCode", code: "views/Rows.tsx" },
        ],
      },
      { marker: "2.", inlines: [{ type: "text", text: "Run tests" }] },
    ],
  });
});

test("fenced code blocks support matching length (4-backtick nesting) and degrade unclosed fences to plain text", () => {
  const nested = [
    "````md",
    "```ts",
    "const x = 1;",
    "```",
    "````",
  ].join("\n");
  const doc = parseUserMarkdown(nested);
  expect(doc.hasRichNodes).toBe(true);
  expect(doc.codeBlockCount).toBe(1);
  expect(userMarkdownExtraFoldLines(nested)).toBe(3);
  expect(doc.blocks).toEqual([
    {
      type: "codeBlock",
      lang: "md",
      code: "```ts\nconst x = 1;\n```",
    },
  ]);

  // Unclosed fence degrades cleanly to plain text (even if it contains ** or ` inside)
  const unclosed = "```ts\nconst **a** = `1`;\n- item";
  expect(hasUserMarkdown(unclosed)).toBe(false);
  expect(userMarkdownExtraFoldLines(unclosed)).toBe(0);

  // Inline code cannot cross newline
  expect(hasUserMarkdown("start `unclosed\nnext` line")).toBe(false);
  expect(hasUserMarkdown("inline `code` ok")).toBe(true);
  // Multi-backtick inline code containing literal backtick
  const multi = parseUserMarkdown("Use `` `code` `` here");
  expect(multi.blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "Use " },
        { type: "inlineCode", code: "`code`" },
        { type: "text", text: " here" },
      ],
    },
  ]);
});

test("link whitelist enforces http/https/mailto and supports balanced parentheses in URLs", () => {
  expect(isSafeUserLinkUrl("https://en.wikipedia.org/wiki/Function_(mathematics)")).toBe(true);
  expect(isSafeUserLinkUrl("http://example.com/a?b=1#c")).toBe(true);
  expect(isSafeUserLinkUrl("mailto:team@pipi.dev")).toBe(true);

  expect(isSafeUserLinkUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeUserLinkUrl("JAVASCRIPT:alert(1)")).toBe(false);
  expect(isSafeUserLinkUrl("file:///etc/passwd")).toBe(false);
  expect(isSafeUserLinkUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  expect(isSafeUserLinkUrl("vbscript:msgbox(1)")).toBe(false);
  expect(isSafeUserLinkUrl("pipi://session/123")).toBe(false);
  expect(isSafeUserLinkUrl("tailscale://node")).toBe(false);
  expect(isSafeUserLinkUrl("https://example.com/\x00bad")).toBe(false);
  expect(isSafeUserLinkUrl("https://example.com/a b")).toBe(false);
  expect(isSafeUserLinkUrl("/etc/passwd")).toBe(false);
  expect(isSafeUserLinkUrl("//evil.com")).toBe(false);

  // Balanced parens link parses properly
  const wiki = parseUserMarkdown("See [Wiki](https://en.wikipedia.org/wiki/Function_(mathematics)) now");
  expect(wiki.hasRichNodes).toBe(true);
  expect(wiki.blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "See " },
        {
          type: "link",
          url: "https://en.wikipedia.org/wiki/Function_(mathematics)",
          inlines: [{ type: "text", text: "Wiki" }],
        },
        { type: "text", text: " now" },
      ],
    },
  ]);

  // Unsafe schemes degrade to plain text at parse time
  expect(hasUserMarkdown("[x](javascript:alert(1))")).toBe(false);
  expect(hasUserMarkdown("[x](file:///etc/passwd)")).toBe(false);
  expect(hasUserMarkdown("[x](pipi://open/1)")).toBe(false);
  expect(hasUserMarkdown("[x](data:text/html,hi)")).toBe(false);
  expect(hasUserMarkdown("[x](vbscript:1)")).toBe(false);
  expect(hasUserMarkdown("[x](tailscale://a)")).toBe(false);
});

test("single newlines are preserved (breaks: true)", () => {
  const doc = parseUserMarkdown("Line 1 with `code`\nLine 2 right below");
  expect(doc.hasRichNodes).toBe(true);
  expect(doc.blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "Line 1 with " },
        { type: "inlineCode", code: "code" },
        { type: "break" },
        { type: "text", text: "Line 2 right below" },
      ],
    },
  ]);
});

test("AST keeps @mentions inside code blocks and inline code separate from prose leaf nodes", () => {
  const msg = "@Pip 请看 `@Component` 和:\n```ts\n@Component()\nclass Demo { /* @Pip */ }\n```";
  const doc = parseUserMarkdown(msg);
  expect(doc.hasRichNodes).toBe(true);
  const blocks: UserMdBlock[] = doc.blocks;
  expect(blocks.length).toBe(2);
  expect(blocks[0]!.type).toBe("paragraph");
  const inlines: UserMdInline[] = blocks[0]!.type === "paragraph" ? blocks[0]!.inlines : [];
  // `@Pip ` is a text leaf, `@Component` is an inlineCode node (never touched by mention splitter)
  expect(inlines[0]).toEqual({ type: "text", text: "@Pip 请看 " });
  expect(inlines[1]).toEqual({ type: "inlineCode", code: "@Component" });
  expect(blocks[1]).toEqual({
    type: "codeBlock",
    lang: "ts",
    code: "@Component()\nclass Demo { /* @Pip */ }",
  });
});

test("thousands of unclosed inline markers stay linear and preserve the exact plain text", () => {
  for (const sample of ["**x ".repeat(8192), "[x ".repeat(8192)]) {
    const started = performance.now();
    const doc = parseUserMarkdown(sample);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(50);
    expect(doc.hasRichNodes).toBe(false);
    expect(doc.blocks).toEqual([{ type: "paragraph", inlines: [{ type: "text", text: sample }] }]);
  }
  expect(hasUserMarkdown("**broken\n**ok**")).toBe(true);
  expect(hasUserMarkdown("[broken\n[x](https://example.com)")).toBe(true);
});

test("large pasted logs stay linear and degrade cleanly without breaking normal diff hunk + list semantics", () => {
  // 1. 10,000-line contiguous `[INFO]` log (contains `[`, bypassing QUICK_MD_HINT)
  //    must degrade immediately on the plain-text fast path in milliseconds.
  const hugeLog = Array.from({ length: 10_000 }, (_, i) => `[INFO] worker-pool tick=${i} status=ok`).join("\n");
  const t0 = performance.now();
  expect(hasUserMarkdown(hugeLog)).toBe(false);
  expect(userMarkdownExtraFoldLines(hugeLog)).toBe(0);
  const degraded = parseUserMarkdown(hugeLog);
  const hugeElapsedMs = performance.now() - t0;
  expect(degraded.hasRichNodes).toBe(false);
  expect(degraded.codeBlockCount).toBe(0);
  expect(degraded.blocks).toEqual([{ type: "paragraph", inlines: [{ type: "text", text: hugeLog }] }]);
  expect(hugeElapsedMs).toBeLessThan(150);

  // 2. Within-budget contiguous `[INFO]` log exercises the full O(n) precomputed diff mask
  //    (360 lines, <= 400 lines and <= 32 KiB) and remains fast and linear.
  const mediumLog = Array.from({ length: 360 }, (_, i) => `[INFO] line=${i} ok`).join("\n");
  const t1 = performance.now();
  expect(hasUserMarkdown(mediumLog)).toBe(false);
  const mediumElapsedMs = performance.now() - t1;
  expect(mediumElapsedMs).toBeLessThan(150);

  // 3. Normal bare diff hunk and normal unordered list separated by a blank line keep
  //    exact original rendering semantics: diff paragraph stays plain, list stays list.
  const mixed = [
    "- removed line",
    "+ added line",
    "",
    "- real bullet one",
    "- real bullet `two`",
  ].join("\n");
  const parsed = parseUserMarkdown(mixed);
  expect(parsed.hasRichNodes).toBe(true);
  expect(parsed.blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "- removed line" },
        { type: "break" },
        { type: "text", text: "+ added line" },
      ],
    },
    {
      type: "list",
      ordered: false,
      items: [
        { marker: "•", inlines: [{ type: "text", text: "real bullet one" }] },
        {
          marker: "•",
          inlines: [
            { type: "text", text: "real bullet " },
            { type: "inlineCode", code: "two" },
          ],
        },
      ],
    },
  ]);
});
