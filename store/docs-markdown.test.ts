// Document store Markdown preservation: opening wikilink notes never dirties or
// rewrites disk, and saving edits keeps `[[...]]` / `![[...]]` unescaped while
// leaving standard Markdown links and code escapes intact.
//
//   nsh test store/docs-markdown.test.ts
import * as fs from "fs/promises";
import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import { useBackend } from "./backend";
import { applyDocEdit, closeDoc, docFileContent, ensureDoc, flushDoc, syncDoc } from "./docs";

async function waitLoaded(path: string, timeoutMs = 2000) {
  const doc = ensureDoc(path);
  const deadline = Date.now() + timeoutMs;
  while (!doc.session() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  if (!doc.session()) throw new Error(`doc did not load in time: ${path}`);
  return doc;
}

test("opening a Markdown document with wikilinks never dirties or rewrites the file on disk", async () => {
  const dir = `/tmp/pipi-doc-wikilink-open-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const file = `${dir}/logseq-note.md`;
  const original = "tags:: [[工具/应用]]\n\nSee [[Page|Alias]] and [[a/b]].\n";
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    const beforeStat = await fs.stat(file);
    const doc = await waitLoaded(file);
    expect(doc.readOnly()).toBe(false);
    expect(doc.dirty()).toBe(false);
    expect(await docFileContent(file)).toBe(original);

    await syncDoc(file);
    await flushDoc(file);
    await new Promise((r) => setTimeout(r, 900));

    expect(doc.dirty()).toBe(false);
    const afterDisk = await fs.readFile(file, "utf8");
    const afterStat = await fs.stat(file);
    expect(afterDisk).toBe(original);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    await closeDoc(file);
    expect(await fs.readFile(file, "utf8")).toBe(original);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});

test("editing and saving a document preserves wikilinks, embeds, standard links, and code escapes", async () => {
  const dir = `/tmp/pipi-doc-wikilink-edit-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const file = `${dir}/obsidian-note.md`;
  const original = [
    "tags:: [[工具/应用]]",
    "",
    "Links: [[Page|Alias]], [[a/b]], [[my_note]], ![[diagram_1.png]], and [docs](https://example.com).",
    "",
    "Inline code `\\[\\[keep_escaped\\]\\]` and `[[code_link]]`.",
    "",
    "```md",
    "\\[\\[fenced_escaped\\]\\]",
    "[[fenced_link]]",
    "```",
    "",
  ].join("\n");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    const doc = await waitLoaded(file);
    expect(doc.dirty()).toBe(false);

    const applied = applyDocEdit(file, "append", "New paragraph added.");
    expect(applied).toBe(true);
    await flushDoc(file);

    const saved = await fs.readFile(file, "utf8");
    expect(saved).toContain("tags:: [[工具/应用]]");
    expect(saved).not.toContain("\\[\\[工具/应用\\]\\]");
    expect(saved).toContain("[[Page|Alias]]");
    expect(saved).not.toContain("\\[\\[Page\\|Alias\\]\\]");
    expect(saved).toContain("[[a/b]]");
    expect(saved).toContain("[[my_note]]");
    expect(saved).toContain("![[diagram_1.png]]");
    expect(saved).toContain("[docs](https://example.com)");
    expect(saved).toContain("`\\[\\[keep_escaped\\]\\]`");
    expect(saved).toContain("`[[code_link]]`");
    expect(saved).toContain("```md\n\\[\\[fenced_escaped\\]\\]\n[[fenced_link]]\n```");
    expect(saved).toContain("New paragraph added.");

    await closeDoc(file);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});

test("opening and closing a frontmatter-only note-*.md never deletes or modifies the file on disk", async () => {
  const dir = `/tmp/pipi-doc-frontmatter-close-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const docsDir = `${dir}/docs`;
  const file = `${docsDir}/note-project.md`;
  const original = '---\ntags: "[[工具/应用]]"\n---\n';
  await fs.mkdir(docsDir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    const doc = await waitLoaded(file);
    expect(doc.dirty()).toBe(false);
    expect(await docFileContent(file)).toBe(original);
    await closeDoc(file);
    expect(await fs.exists(file)).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(original);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});

test("deleting an earlier [[Page]] preserves a later explicit \\[[Page\\]] and applyDocEdit keeps inserted literals", async () => {
  const dir = `/tmp/pipi-doc-delete-no-shift-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const file = `${dir}/shift-safe.md`;
  const original = "First [[Page]] link.\n\nLiteral \\[\\[Page\\]\\] example.\n";
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    const doc = await waitLoaded(file);
    const session = doc.session()!;
    // Remove the first paragraph (`First [[Page]] link.`) and append an explicitly escaped literal via DocOrb edit.
    session.setContent("Literal \\[\\[Page\\]\\] example.\n", "markdown");
    expect(applyDocEdit(file, "append", "AI example: \\[\\[Inserted\\]\\] and [[Live]].")).toBe(true);
    await flushDoc(file);
    const saved = await fs.readFile(file, "utf8");
    expect(saved).toContain("Literal \\[\\[Page\\]\\] example.");
    expect(saved).toContain("AI example: \\[\\[Inserted\\]\\] and [[Live]].");
    await closeDoc(file);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});

test("editing a document with mixed explicit escaped and real wikilinks preserves literals without activating them", async () => {
  const dir = `/tmp/pipi-doc-mixed-escaped-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const file = `${dir}/mixed.md`;
  const original = "Literal \\[\\[Page\\]\\] stays escaped, while [[Page]] and [[_my_note]] stay links.\n";
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    await waitLoaded(file);
    expect(applyDocEdit(file, "append", "Appended line.")).toBe(true);
    await flushDoc(file);
    const saved = await fs.readFile(file, "utf8");
    expect(saved).toContain("Literal \\[\\[Page\\]\\] stays escaped, while [[Page]] and [[_my_note]] stay links.");
    expect(saved).toContain("Appended line.");
    await closeDoc(file);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});

test("editing a document with inline and linked images preserves paragraphs and links", async () => {
  const dir = `/tmp/pipi-doc-inline-images-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const file = `${dir}/readme.md`;
  const original = "Status: [![CI](https://example.com/ci.svg)](https://example.com/runs) and ![icon](https://example.com/icon.png) inline.\n";
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, original);
  try {
    useBackend(fakeBackend({ dataDir: dir }));
    await waitLoaded(file);
    expect(applyDocEdit(file, "append", "Next paragraph.")).toBe(true);
    await flushDoc(file);
    const saved = await fs.readFile(file, "utf8");
    expect(saved).toContain("[![CI](https://example.com/ci.svg)](https://example.com/runs)");
    expect(saved).toContain("Status: [![CI](https://example.com/ci.svg)](https://example.com/runs) and ![icon](https://example.com/icon.png) inline.");
    expect(saved).toContain("Next paragraph.");
    await closeDoc(file);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
});
