// Global Settings → Memory view: jargon-free rows (no 4KB meter, no manual
// capture box, no kind labels, no pinned/other headings, no "Global" text),
// globe/avatar ownership icons, stripped Markdown collapsed previews,
// cross-agent filtering, undoable forgetting, and live-broadcast lifecycle.
import { expect, open, test } from "nsh/test";
import { stripMarkdownPreview } from "./store/memory";

const now = Date.now();

type MemorySeed = {
  id: string;
  persona_id?: string;
  scope?: string;
  kind?: string;
  title: string;
  content: string;
  pinned?: number;
  created_at?: number;
  updated_at?: number;
  project?: string;
};

const memory = (seed: MemorySeed) => ({
  persona_id: "default",
  scope: "persona",
  kind: "fact",
  tags: "",
  pinned: 0,
  created_at: now - 2 * 3_600_000,
  updated_at: now - 2 * 3_600_000,
  archived_at: null,
  ...seed,
});

const launch = (memories: MemorySeed[], storage: Record<string, string> = {}) =>
  open("./dev/AgentMemoryTabStage.tsx", {
    width: 900,
    height: 700,
    platform: "macos",
    locale: "en-US",
    storage: {
      "pipi.prefs.v1": "{}",
      "harness.memories": JSON.stringify(memories.map((seed) => memory(seed))),
      ...storage,
    },
  });

test("stripMarkdownPreview cleans bold, inline code, headings, links, and lists while preserving snake_case identifiers", () => {
  expect(stripMarkdownPreview("**Dark mode** with `jet-mono` font")).toBe("Dark mode with jet-mono font");
  expect(stripMarkdownPreview("## Architecture\n- Uses [SQLite](https://sqlite.org) for `memory_db`\n- Keeps snake_case_name intact")).toBe(
    "Architecture Uses SQLite for memory_db Keeps snake_case_name intact",
  );
  expect(stripMarkdownPreview("> _Calm_ and ~~noisy~~\n```ts\nconst x = 1;\n```")).toBe("Calm and noisy const x = 1;");
});

test("empty states use the memory and search marks only when no rows are visible", async () => {
  const empty = await launch([]);
  await empty.waitFor("id:agent-memory-empty");
  expect(empty.count("id:agent-memory-empty-mark")).toBe(1);
  expect(empty.count("id:agent-memory-empty-search")).toBe(0);
  // Zero manual capture box or KB budget meter.
  expect(empty.count("id:agent-memory-capture")).toBe(0);
  expect(empty.count("id:agent-memory-budget-value")).toBe(0);

  const filled = await launch([{ id: "m_mark", title: "A remembered fact", content: "A remembered fact" }]);
  await filled.waitFor("id:agent-memory-row-m_mark");
  expect(filled.count("id:agent-memory-empty")).toBe(0);
  expect(filled.count("id:agent-memory-empty-mark")).toBe(0);
  expect(filled.count("id:agent-memory-empty-search")).toBe(0);
});

test("renders zero engineering jargon (no kind labels, no 4KB meter, no group headings, no 'Global' text) and uses symbols instead", async () => {
  const app = await launch([
    { id: "m_pin", title: "Always speak concisely", content: "Always speak concisely", kind: "preference", pinned: 1, scope: "global", persona_id: "global" },
    { id: "m_dec", title: "SQLite storage", content: "Use **SQLite** with `WAL` mode and [docs](https://sqlite.org)", kind: "decision", persona_id: "default" },
    { id: "m_other", title: "Weekly paper digest", content: "Focus on systems papers", kind: "thread", persona_id: "researcher" },
  ]);
  await app.waitFor("id:agent-memory-row-m_pin");
  await app.waitFor("id:agent-memory-row-m_dec");
  await app.waitFor("id:agent-memory-row-m_other");

  // Pinned entries appear above unpinned entries with a quiet divider and pin icon, never headings or budget meters.
  expect(app.count("id:agent-memory-pinned-icon-m_pin")).toBe(1);
  expect(app.count("id:agent-memory-pinned-divider")).toBe(1);
  expect(app.count("id:agent-memory-budget-value")).toBe(0);
  expect(app.count("id:agent-memory-budget-bar")).toBe(0);
  expect(app.count("id:agent-memory-capture")).toBe(0);

  // Ownership symbols: globe for global, 16px persona avatar for persona-specific.
  expect(app.count("id:agent-memory-owner-global-m_pin")).toBe(1);
  expect(app.count("id:agent-memory-owner-persona-m_dec")).toBe(1);
  expect(app.count("id:agent-memory-owner-persona-m_other")).toBe(1);

  // Zero schema jargon or redundant headings in rendered text.
  const allTexts = app.texts().join("\n");
  for (const forbidden of ["Preference", "Decision", "Fact", "Thread", "Person", "Global", "Other memories", "loaded into every new chat", "4 KB"]) {
    expect(allTexts).not.toContain(forbidden);
  }

  // Collapsed preview strips raw Markdown syntax.
  expect(app.texts().some((text) => text.includes("Use SQLite with WAL mode and docs"))).toBe(true);
  expect(app.texts().some((text) => text.includes("**SQLite**"))).toBe(false);

  // Clicking expands in place to reveal original saved content untouched.
  await app.press("id:agent-memory-row-m_dec");
  await app.waitUntil(() => app.texts().some((text) => text.includes("**SQLite**")));
});

test("searching without matches uses the search empty mark", async () => {
  const app = await launch([
    { id: "m_one", title: "First memory", content: "First memory" },
    { id: "m_two", title: "Second memory", content: "Second memory" },
  ]);
  await app.waitFor("id:agent-memory-search");
  expect(app.count("id:agent-memory-empty-search")).toBe(0);
  await app.type("id:agent-memory-search", "nothing matches this");
  await app.waitFor("id:agent-memory-empty-search");
  expect(app.count("id:agent-memory-empty-mark")).toBe(0);
  expect(app.count("id:agent-memory-row-m_one")).toBe(0);
});

test("cross-agent filters narrow by All, shared globe, and individual Super Agent", async () => {
  const app = await launch([
    { id: "m_pip", title: "Pip memory", content: "Pip memory", persona_id: "default" },
    { id: "m_researcher", title: "Researcher memory", content: "Researcher memory", persona_id: "researcher" },
    { id: "m_global", title: "Shared rule", content: "Shared rule", scope: "global", persona_id: "global" },
  ]);
  await app.waitFor("id:agent-memory-filters");
  expect(app.count("id:agent-memory-row-m_pip")).toBe(1);
  expect(app.count("id:agent-memory-row-m_researcher")).toBe(1);
  expect(app.count("id:agent-memory-row-m_global")).toBe(1);

  await app.press("id:agent-memory-filter-global");
  await app.waitUntil(() => app.count("id:agent-memory-row-m_pip") === 0);
  expect(app.count("id:agent-memory-row-m_global")).toBe(1);
  expect(app.count("id:agent-memory-row-m_researcher")).toBe(0);

  await app.press("id:agent-memory-filter-persona");
  await app.waitFor("id:agent-memory-filter-persona-researcher");
  await app.press("id:agent-memory-filter-persona-researcher");
  await app.waitUntil(() => app.count("id:agent-memory-row-m_global") === 0);
  expect(app.count("id:agent-memory-row-m_researcher")).toBe(1);
  expect(app.count("id:agent-memory-row-m_pip")).toBe(0);

  await app.press("id:agent-memory-filter-all");
  await app.waitFor("id:agent-memory-row-m_pip");
  expect(app.count("id:agent-memory-row-m_researcher")).toBe(1);
  expect(app.count("id:agent-memory-row-m_global")).toBe(1);
});

test("hairline rows dedupe single-line bodies and expand project details in place", async () => {
  const repeated = "Use concise commit messages";
  const multiline = "Release checklist\n\nVerify typecheck, invariants, and the screenshot before tagging.";
  const app = await launch([
    { id: "m_repeat", title: repeated, content: repeated },
    { id: "m_multi", title: "Release checklist", content: multiline, scope: "project", project: "/Users/pip/code/pipi" },
  ]);
  await app.waitFor("id:agent-memory-row-m_repeat");
  expect(app.count(`text:${repeated}`)).toBe(1);
  expect(app.count("text:~/code/pipi")).toBe(0);
  const before = app.layout("id:agent-memory-row-m_multi")!.height;
  await app.press("id:agent-memory-row-m_multi");
  await app.waitFor("text:~/code/pipi");
  const after = app.layout("id:agent-memory-row-m_multi")!.height;
  expect(after).toBeGreaterThan(before);
});

test("forget archives a row and the toast undo restores it", async () => {
  const app = await launch([{ id: "m_forget", title: "Forget me gently", content: "Forget me gently" }]);
  await app.waitFor("id:agent-memory-row-m_forget");
  await app.press("id:agent-memory-forget-m_forget");
  await app.waitUntil(() => app.count("id:agent-memory-row-m_forget") === 0);
  await app.waitFor("text:Undo");
  await app.press("text:Undo");
  await app.waitFor("id:agent-memory-row-m_forget");
});

test("switching away closes the memory listener and reactivation prepares again", async () => {
  const app = await launch([{ id: "m_live", title: "Live memory", content: "Live memory" }]);
  await app.waitFor("id:agent-memory-row-m_live");
  await app.waitUntil(() => Number(app.storage()["harness.memoryTabListCount"] ?? "0") >= 1);
  const initial = Number(app.storage()["harness.memoryTabListCount"] ?? "0");
  await app.press("id:stage-memory-broadcast");
  await app.waitUntil(() => Number(app.storage()["harness.memoryTabListCount"] ?? "0") > initial);
  const whileActive = Number(app.storage()["harness.memoryTabListCount"] ?? "0");
  await app.press("id:stage-memory-deactivate");
  await new Promise((resolve) => setTimeout(resolve, 80));
  await app.press("id:stage-memory-broadcast");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(Number(app.storage()["harness.memoryTabListCount"] ?? "0")).toBe(whileActive);
  await app.press("id:stage-memory-activate");
  await app.waitUntil(() => Number(app.storage()["harness.memoryTabListCount"] ?? "0") > whileActive);
});
