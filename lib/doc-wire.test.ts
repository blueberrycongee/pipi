import { expect, test } from "nsh/test";
import { composeDocMessage, composeReplyMessage, extractEscapedWikilinks, mergeEscapedWikilinkPlans, plainMarkdown, restoreMarkdownWikilinks, splitDocMessage, splitReplyMessage, stripReplyMessage, titleWords } from "./doc-wire";

// A document riding on a message: what goes to the agent, and what the bubble reads back.
//
//   nsh test lib/doc-wire.test.ts

const NOTE = "/Users/pip/Library/Application Support/pipi/docs/note.md";

test("a document sent without a word is the message itself", () => {
  expect(composeDocMessage("", [{ path: NOTE, text: "# Brief\n\nShip the tabs.\n" }])).toBe("# Brief\n\nShip the tabs.");
  expect(composeDocMessage("  ", [{ path: NOTE, text: "only this passage", excerpt: true }])).toBe("only this passage");
});

test("words come first, then the document in a block that names its file", () => {
  const wire = composeDocMessage("Tighten the second paragraph", [{ path: NOTE, text: "# Brief\n\nShip the tabs.\n" }]);
  expect(wire).toBe(`Tighten the second paragraph\n\n<document path="${NOTE}">\n# Brief\n\nShip the tabs.\n</document>`);
  expect(splitDocMessage(wire)).toEqual({ said: "Tighten the second paragraph", docs: [{ path: NOTE, text: "# Brief\n\nShip the tabs." }] });
});

test("a passage and a whole document ride together, each read back as it went", () => {
  const parts = [
    { path: NOTE, text: "the passage", excerpt: true },
    { path: "/tmp/plan.md", text: "# Plan" },
  ];
  const wire = composeDocMessage("Compare these", parts);
  expect(splitDocMessage(wire)).toEqual({ said: "Compare these", docs: parts });
  // Without words there is still more than one thing to tell apart: blocks, no bare text.
  expect(splitDocMessage(composeDocMessage("", parts))).toEqual({ said: "", docs: parts });
});

test("a document that would read as a command goes in a block", () => {
  expect(composeDocMessage("", [{ path: NOTE, text: "/compact\n" }])).toBe(`<document path="${NOTE}">\n/compact\n</document>`);
  expect(composeDocMessage("", [{ path: NOTE, text: "![shot](a.png)\n\ntext" }]).startsWith("<document ")).toBe(true);
});

test("a message that only mentions the tags is left alone", () => {
  const plain = 'Wrap it in <document path="x"> please';
  expect(splitDocMessage(plain)).toEqual({ said: plain, docs: [] });
  const unclosed = 'Look\n\n<document path="x">\nnever closed';
  expect(splitDocMessage(unclosed)).toEqual({ said: unclosed, docs: [] });
});

test("a document quoting a closing tag ends where the message does", () => {
  const text = "How blocks end:\n</document>\n\nlike that.";
  const wire = composeDocMessage("Explain", [{ path: NOTE, text }]);
  expect(splitDocMessage(wire)).toEqual({ said: "Explain", docs: [{ path: NOTE, text }] });
});

test("a path with a quote survives the attribute", () => {
  const path = '/tmp/say "hi".md';
  expect(splitDocMessage(composeDocMessage("x", [{ path, text: "t" }])).docs[0].path).toBe(path);
});

test("the serializer's escapes come off; code keeps its backslashes", () => {
  expect(plainMarkdown("foo\\_bar and a \\* b, \\<task> in \\~/dev \\[x\\]")).toBe("foo_bar and a * b, <task> in ~/dev [x]");
  expect(plainMarkdown("a path C:\\\\\\*.txt")).toBe("a path C:\\*.txt");
  expect(plainMarkdown("inline `a\\_b` stays, c\\_d goes")).toBe("inline `a\\_b` stays, c_d goes");
  expect(plainMarkdown("```\nx\\_y\n```\n\nz\\_w")).toBe("```\nx\\_y\n```\n\nz_w");
  expect(plainMarkdown("~~~md\n\\# not a heading\n~~~")).toBe("~~~md\n\\# not a heading\n~~~");
});

test("a hard break is its line break; structure stays", () => {
  expect(plainMarkdown("line one\\\nline two")).toBe("line one\nline two");
  expect(plainMarkdown("# Title\n\n- **bold** item\n- [ ] task\n\n> quote")).toBe("# Title\n\n- **bold** item\n- [ ] task\n\n> quote");
  expect(plainMarkdown("ends in a backslash\\\\")).toBe("ends in a backslash\\");
});

test("a stray backtick stops at its paragraph", () => {
  expect(plainMarkdown("it\\`s a\\_b\n\nnext c\\_d")).toBe("it`s a_b\n\nnext c_d");
  expect(plainMarkdown("open ` never closed a\\_b\n\nnext c\\_d")).toBe("open ` never closed a\\_b\n\nnext c_d");
});

test("restoreMarkdownWikilinks unescapes wikilinks and embeds while leaving links, tables, and code intact", () => {
  expect(restoreMarkdownWikilinks("tags:: \\[\\[工具/应用\\]\\]")).toBe("tags:: [[工具/应用]]");
  expect(restoreMarkdownWikilinks("See \\[\\[Page\\|Alias\\]\\], \\[\\[a/b\\]\\], and \\!\\[\\[img\\_1.png\\]\\]")).toBe(
    "See [[Page|Alias]], [[a/b]], and ![[img_1.png]]",
  );
  expect(restoreMarkdownWikilinks("\\[\\[foo\\_bar\\_baz\\]\\] and \\[\\[\\_index\\]\\] and \\[\\[R\\&D\\]\\]")).toBe(
    "[[foo_bar_baz]] and [[_index]] and [[R&D]]",
  );
  expect(restoreMarkdownWikilinks("[label](https://example.com) and ![alt](a.png)")).toBe(
    "[label](https://example.com) and ![alt](a.png)",
  );
  // Table pipes inside wikilinks stay escaped so GFM table cells are not split.
  expect(restoreMarkdownWikilinks("| Col |\n| --- |\n| \\[\\[Page\\|Alias\\]\\] |")).toBe(
    "| Col |\n| --- |\n| [[Page\\|Alias]] |",
  );
  // Inline code spans and fenced code blocks keep their exact backslashes.
  expect(restoreMarkdownWikilinks("inline `\\[\\[code\\]\\]` and \\[\\[real\\]\\]")).toBe(
    "inline `\\[\\[code\\]\\]` and [[real]]",
  );
  expect(restoreMarkdownWikilinks("```md\n\\[\\[fenced\\]\\]\n```\n\n\\[\\[outside\\]\\]")).toBe(
    "```md\n\\[\\[fenced\\]\\]\n```\n\n[[outside]]",
  );
  expect(restoreMarkdownWikilinks("~~~md\n\\[\\[tilde\\]\\]\n~~~\n\n\\[\\[after\\]\\]")).toBe(
    "~~~md\n\\[\\[tilde\\]\\]\n~~~\n\n[[after]]",
  );
});

test("restoreMarkdownWikilinks respects explicit escaped literals, backslash parity, code blocks, quote fences, tables, underscores, and nesting", () => {
  // 1. Mixed real + explicitly escaped occurrences of the same wikilink token.
  const source = "Use \\[\\[Page\\]\\] to link [[Page]] and \\[\\[Other\\]\\].";
  const plan = extractEscapedWikilinks(source);
  const serialized = "Use \\[\\[Page\\]\\] to link \\[\\[Page\\]\\] and \\[\\[Other\\]\\].";
  expect(restoreMarkdownWikilinks(serialized, { preserveEscaped: plan })).toBe(
    "Use \\[\\[Page\\]\\] to link [[Page]] and \\[\\[Other\\]\\].",
  );
  // Simple Set preservation also works.
  expect(restoreMarkdownWikilinks("\\[\\[Literal\\]\\] and \\[\\[Live\\]\\]", { preserveEscaped: new Set(["[[Literal]]"]) })).toBe(
    "\\[\\[Literal\\]\\] and [[Live]]",
  );

  // 2. Backslash parity before `\[` and backticks.
  expect(restoreMarkdownWikilinks("\\\\\\\\\\[\\[x\\]\\]")).toBe("\\\\\\\\[[x]]");
  expect(restoreMarkdownWikilinks("\\\\`\\[\\[in_code\\]\\]` and \\\\\\`\\[\\[outside\\]\\]")).toBe(
    "\\\\`\\[\\[in_code\\]\\]` and \\\\\\`[[outside]]",
  );

  // 3. 4-space and Tab indented code blocks stay untouched.
  expect(restoreMarkdownWikilinks("    \\[\\[indented\\]\\]\n\t\\[\\[tabbed\\]\\]\n\n\\[\\[prose\\]\\]")).toBe(
    "    \\[\\[indented\\]\\]\n\t\\[\\[tabbed\\]\\]\n\n[[prose]]",
  );

  // 4. Blockquote-nested code fences (`> ~~~` and `> ``` `) stay untouched.
  expect(restoreMarkdownWikilinks("> ~~~md\n> \\[\\[quoted_fence\\]\\]\n> ~~~\n>\n> \\[\\[quoted_prose\\]\\]")).toBe(
    "> ~~~md\n> \\[\\[quoted_fence\\]\\]\n> ~~~\n>\n> [[quoted_prose]]",
  );
  expect(restoreMarkdownWikilinks("> ```\n> \\[\\[quoted_bt\\]\\]\n> ```")).toBe(
    "> ```\n> \\[\\[quoted_bt\\]\\]\n> ```",
  );

  // 5. GFM tables without leading `|` keep `\|` inside wikilinks so columns are not split.
  expect(restoreMarkdownWikilinks("Col A | Col B\n--- | ---\n\\[\\[Page\\|Alias\\]\\] | ok")).toBe(
    "Col A | Col B\n--- | ---\n[[Page\\|Alias]] | ok",
  );

  // 6. Leading and double underscores in filenames restore cleanly without creating emphasis.
  expect(restoreMarkdownWikilinks("\\[\\[\\_my\\_note\\]\\] and \\[\\[a\\_\\_b\\]\\] and \\[\\[dir/\\_index\\]\\]")).toBe(
    "[[_my_note]] and [[a__b]] and [[dir/_index]]",
  );

  // 7. Nested bracket constructs and standard Markdown links are conservatively left untouched.
  expect(restoreMarkdownWikilinks("\\[\\[outer \\[\\[inner\\]\\]\\]\\]")).toBe("\\[\\[outer \\[\\[inner\\]\\]\\]\\]");
  expect(restoreMarkdownWikilinks("[label \\[\\[inside\\]\\]](https://example.com) and \\[\\[outside\\]\\]")).toBe(
    "[label \\[\\[inside\\]\\]](https://example.com) and [[outside]]",
  );

  // 8. Line-context fingerprinting: deleting an earlier `[[Page]]` line never shifts/activates a later `\[\[Page\]\]`.
  const twoLines = "First [[Page]] link.\n\nLiteral \\[\\[Page\\]\\] example.";
  const twoLinePlan = extractEscapedWikilinks(twoLines);
  expect(restoreMarkdownWikilinks("Literal \\[\\[Page\\]\\] example.", { preserveEscaped: twoLinePlan })).toBe(
    "Literal \\[\\[Page\\]\\] example.",
  );
  // Adding a brand-new real `[[Page]]` on a new line still restores cleanly while the literal line stays escaped.
  expect(
    restoreMarkdownWikilinks("New \\[\\[Page\\]\\] link.\n\nLiteral \\[\\[Page\\]\\] example.", { preserveEscaped: twoLinePlan }),
  ).toBe("New [[Page]] link.\n\nLiteral \\[\\[Page\\]\\] example.");

  // 9. Merging plans preserves both original and inserted explicitly-escaped literals.
  const merged = mergeEscapedWikilinkPlans(twoLinePlan, extractEscapedWikilinks("Inserted \\[\\[NewLiteral\\]\\] note."));
  expect(
    restoreMarkdownWikilinks("Literal \\[\\[Page\\]\\] example.\n\nInserted \\[\\[NewLiteral\\]\\] note.", { preserveEscaped: merged }),
  ).toBe("Literal \\[\\[Page\\]\\] example.\n\nInserted \\[\\[NewLiteral\\]\\] note.");
});

test("inline document editor context instructs direct edits while staying invisible to bubbles and titles", () => {
  const full = composeDocMessage("Write an architecture overview", [{ path: NOTE, text: "" }], {
    path: NOTE,
    editable: true,
    scope: "document",
  });
  expect(full).toContain('<doc_editor_context path="');
  expect(full).toContain(`directly into "${NOTE}"`);
  expect(splitDocMessage(full)).toEqual({
    said: "Write an architecture overview",
    docs: [{ path: NOTE, text: "" }],
  });
  expect(titleWords(full)).toBe("Write an architecture overview");

  const sel = composeDocMessage("Tighten this", [{ path: NOTE, text: "Selected words.", excerpt: true }], {
    path: NOTE,
    editable: true,
    scope: "selection",
  });
  expect(sel).toContain('scope="selection"');
  expect(sel).toContain("only that selected passage in-place");
  expect(splitDocMessage(sel)).toEqual({
    said: "Tighten this",
    docs: [{ path: NOTE, text: "Selected words.", excerpt: true }],
  });

  const ro = composeDocMessage("Summarize", [{ path: NOTE, text: "# Doc" }], {
    path: NOTE,
    editable: false,
  });
  expect(ro).toContain('editable="false"');
  expect(splitDocMessage(ro)).toEqual({
    said: "Summarize",
    docs: [{ path: NOTE, text: "# Doc" }],
  });
});

test("titles unwrap pipi-message envelopes and never expose their protocol head", () => {
  const envelope = '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nFix the sidebar title\n</pipi-message>';
  expect(titleWords(envelope)).toBe("Fix the sidebar title");
  expect(titleWords(`<pipi-persona name="Pip">persona</pipi-persona>\n\n${envelope}`)).toBe("Fix the sidebar title");
});

test("titles strip handoff and editor protocol prefixes inside an envelope", () => {
  const text = [
    '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">',
    '<conversation_handoff from="pi">notes</conversation_handoff>',
    'User message:',
    'Readable task title',
    '<doc_editor_context path="/tmp/a.md">edit instructions</doc_editor_context>',
    '</pipi-message>',
  ].join("\n");
  expect(titleWords(text)).toBe("Readable task title");
});

test("a clipped pipi-message envelope still loses its protocol head", () => {
  expect(titleWords('<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nReadable words survived…')).toBe("Readable words survived…");
});

test("a quote reply round-trips escaped metadata and never becomes the visible words", () => {
  const wire = composeReplyMessage(
    { target: "a:2#b1", author: 'Pip "ghost" & friends', excerpt: "A <sharp> answer\nwith lines", images: 2, side: "left" },
    "I mean the second paragraph",
  );
  expect(wire.startsWith('<pipi-reply target="a:2#b1" author="Pip &quot;ghost&quot; &amp; friends" images="2" side="left">')).toBe(true);
  expect(wire).toContain("A &lt;sharp&gt; answer with lines");
  expect(splitReplyMessage(wire)).toEqual({
    said: "I mean the second paragraph",
    reply: { target: "a:2#b1", author: 'Pip "ghost" & friends', excerpt: "A <sharp> answer with lines", images: 2, side: "left" },
  });
  expect(stripReplyMessage(wire)).toBe("I mean the second paragraph");
  expect(titleWords(wire)).toBe("I mean the second paragraph");
  expect(titleWords(`<pipi-persona name="Pip">persona</pipi-persona>\n\n${wire}`)).toBe("I mean the second paragraph");
});

test("a quote excerpt is capped to one compact line", () => {
  const long = `  first\n${"x".repeat(300)}  `;
  const wire = composeReplyMessage({ target: "u:1", author: "You", excerpt: long }, "ok");
  const reply = splitReplyMessage(wire).reply;
  expect(reply?.excerpt.length).toBe(240);
  expect(reply?.excerpt.endsWith("…")).toBe(true);
  expect(reply?.excerpt.includes("\n")).toBe(false);
});

test("text merely mentioning pipi-reply later in the message is left intact", () => {
  const plain = 'Please explain what <pipi-reply target="u:1"> means';
  expect(splitReplyMessage(plain)).toEqual({ said: plain });
  expect(titleWords(plain)).toBe(plain);
});

test("ordinary title words are unchanged", () => {
  expect(titleWords("Please refactor the sidebar")).toBe("Please refactor the sidebar");
});
