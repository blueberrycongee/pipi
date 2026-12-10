// Negative cases for every static gate: each rule must actually fire on the
// violation it names, on a synthetic source — a rule that silently stops
// catching is worse than no rule, because the prose it replaced was deleted.
//
// The last case runs the same linter over the real tree and demands silence:
// this is the "0 false positives" half of the contract.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { lintRepo, loadProject, RULES, unhandedNodeChildren } from "./check-agent-invariants.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifests = {
  nsh: JSON.parse(fs.readFileSync(path.join(root, "nsh.json"), "utf8")),
  pkg: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")),
  theme: JSON.parse(fs.readFileSync(path.join(root, "theme.json"), "utf8")),
};
const EMPTY_BASELINE = JSON.stringify({ generatedBy: "test", description: "test", count: 0, messages: {} });
const EMPTY_EXTRACT = { out: { generatedBy: "test", description: "test", count: 0, messages: {} } };

/** Lints one synthetic file and returns the violations of one rule. */
function lint(rule, file, source, extra = new Map()) {
  const files = new Map([["lib/locales/source-messages.json", EMPTY_BASELINE], ...extra]);
  files.set(file, source);
  return lintRepo({ files, ...manifests, extracted: EMPTY_EXTRACT }).filter((entry) => entry.rule === rule);
}

const fired = (rule, file, source, extra) => {
  const hits = lint(rule, file, source, extra);
  assert.ok(hits.length > 0, `${rule} did not fire on its synthetic violation in ${file}`);
  return hits;
};

test("every rule in the registry has a negative case below", () => {
  assert.deepEqual(Object.keys(RULES), [
    "INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06", "INV-07", "INV-08", "INV-09", "INV-10",
    "INV-11", "INV-12", "INV-13", "INV-14", "INV-15", "INV-16", "INV-17", "INV-18", "INV-19", "INV-20",
    "INV-21", "INV-22",
  ]);
});

test("INV-01 catches raw hex and Tailwind palette classes in components", () => {
  fired("INV-01", "views/Probe.tsx", 'const a = <View class="bg-slate-200 text-[#ff0000]" />;');
  assert.equal(lint("INV-01", "views/Probe.tsx", 'const a = <View class="bg-background text-foreground" />;').length, 0);
});

test("INV-02 catches a direct process.env read and allows lib/env.ts", () => {
  fired("INV-02", "store/probe.ts", "export const k = process.env.OPENAI_API_KEY;");
  assert.equal(lint("INV-02", "lib/env.ts", "export const k = process.env.OPENAI_API_KEY;").length, 0);
});

test("INV-03 catches an unguarded layout animation, a kit use, and one armed after an await", () => {
  fired("INV-03", "views/Probe.tsx", "LayoutAnimation.configureNext({ duration: 200 });");
  fired("INV-03", "ui/Probe.tsx", "animateNextLayout(180);");
  fired("INV-03", "views/Probe.tsx", "if (!isRunning()) { await settle(); animateNextLayout(180); }");
  fired("INV-03", "views/Probe.tsx", "animateLayoutOn(() => isRunning(), 200);");
  assert.equal(lint("INV-03", "views/Probe.tsx", "if (!isRunning()) animateNextLayout(180);").length, 0);
  // Reading the signal as a value is the same gate.
  assert.equal(lint("INV-03", "views/Probe.tsx", "if (!untracked(isRunning)) animateNextLayout(180);").length, 0);
});

test("INV-04 catches enter() inside a surface that renders FloatingLayer", () => {
  fired("INV-04", "views/Probe.tsx", "const x = <FloatingLayer open={true}>{null}</FloatingLayer>;\nconst s = enter();");
  assert.equal(lint("INV-04", "views/Probe.tsx", "const s = enter();").length, 0);
});

test("INV-05 catches display:flex on a deck pane", () => {
  fired("INV-05", "ui/Reveal.tsx", 'const style = active ? { display: "flex" } : { display: "none" };');
});

test("INV-06 catches a scrim carrying a backdrop filter", () => {
  fired("INV-06", "ui/styles.ts", 'export const SCRIM = "bg-scrim backdrop-blur-sm";');
  fired("INV-06", "views/Probe.tsx", 'const a = <View class={`absolute inset-0 ${SCRIM}`} style={{ backdropFilter: "blur(8px)" }} />;');
});

test("INV-07 catches titleBarArea().height outside its two homes", () => {
  fired("INV-07", "views/Probe.tsx", "const h = titleBarArea().height;");
  assert.equal(lint("INV-07", "ui/Zoom.tsx", "const h = titleBarArea().height;").length, 0);
});

test("INV-08 catches a native placeholder on a kit Input", () => {
  fired("INV-08", "ui/Controls.tsx", 'const a = <Input value={v} placeholder="Search" />;');
  assert.equal(lint("INV-08", "ui/Controls.tsx", 'const a = <Input value={v} accessibilityLabel="Search" />;').length, 0);
});

test("INV-09 catches PRESS beside a conditional font weight", () => {
  fired("INV-09", "views/Probe.tsx", 'const a = <Text class={`${PRESS} ${on() ? "font-medium" : "font-normal"}`} />;');
  assert.equal(lint("INV-09", "views/Probe.tsx", 'const a = <Text class={`${PRESS} font-medium`} />;').length, 0);
});

test("INV-10 catches an entrance that animates width", () => {
  fired("INV-10", "ui/motion.ts", "const spec = { keyframes: { width: [0, 1] }, duration: 200 };");
  fired("INV-10", "ui/motion.ts", "const w = createAnimatedValue(0); w.width.timing(1, { duration: 200 });");
  assert.equal(lint("INV-10", "ui/motion.ts", "const spec = { keyframes: { scale: [0.7, 1] }, duration: 200 };").length, 0);
});

test("INV-11 catches an unbounded spring and a slow layer clock", () => {
  fired(
    "INV-11",
    "ui/Reveal.tsx",
    'export const FLOATING_LAYER_TIMING = { openMs: 180, closeMs: 140 } as const;\nexport function FloatingLayer(props: { open: boolean }) {\n  void panelOpacity.spring(1);\n  return null;\n}\n',
  );
  fired(
    "INV-11",
    "ui/Reveal.tsx",
    'export const FLOATING_LAYER_TIMING = { openMs: 180, closeMs: 400 } as const;\nexport function FloatingLayer(props: { open: boolean }) {\n  return null;\n}\n',
  );
});

test("INV-12 catches an Automations settings section", () => {
  fired("INV-12", "lib/settings-sections.ts", 'export const SETTINGS_SECTIONS = [{ id: "automations", label: () => "", icon: "bolt" }];');
  assert.equal(lint("INV-12", "lib/settings-sections.ts", 'export const SETTINGS_SECTIONS = [{ id: "general", label: () => "", icon: "sliders" }];').length, 0);
});

test("INV-13 catches readline and a U+2028 line split", () => {
  fired("INV-13", "sidecar/probe.mjs", 'import readline from "node:readline";');
  fired("INV-13", "sidecar/probe.mjs", 'const lines = raw.split(/\\r?\\n|\\u2028/);');
  assert.equal(lint("INV-13", "sidecar/probe.mjs", 'const lines = raw.split("\\n");').length, 0);
});

test("INV-14 catches a listener open to the network and a loose trigger store", () => {
  fired("INV-14", "sidecar/probe.mjs", "server.listen(0);");
  fired("INV-14", "sidecar/triggers.mjs", "fs.writeFileSync(file, json, { mode: 0o644 });");
  assert.equal(lint("INV-14", "sidecar/probe.mjs", 'server.listen(0, "127.0.0.1");').length, 0);
});

test("INV-15 catches a Node child spawned without the handoff environment", () => {
  const daemon = (body) => `import { sidecarHandoffEnv } from "./env-paths.mjs";\n${body}`;
  assert.equal(unhandedNodeChildren(daemon("const child = spawn(pipiNodeExecutable(), [HELPER], { env: { ...childEnv(), ...sidecarHandoffEnv() } });")).length, 0);
  fired("INV-15", "sidecar/pipi-daemon.mjs", daemon("const child = spawn(pipiNodeExecutable(), [HELPER], { env: { ...childEnv() } });"));
  fired("INV-15", "sidecar/pipi-daemon.mjs", daemon("const child = spawn(pipiNodeExecutable(), [HELPER]);"));
});

test("INV-16 catches baseline drift and an exclamation mark in UI copy", () => {
  const extracted = { out: { generatedBy: "test", description: "test", count: 1, messages: { "Save": "保存" } } };
  const drift = lintRepo({
    files: new Map([
      ["lib/locales/source-messages.json", JSON.stringify({ count: 1, messages: { "Save": "存储" } })],
      ["sidecar/pipi-daemon.mjs", "// daemon"],
    ]),
    ...manifests,
    extracted,
  }).filter((entry) => entry.rule === "INV-16");
  assert.ok(drift.some((entry) => /drift/.test(entry.message)), "the baseline difference was not reported");

  const loud = lintRepo({
    files: new Map([
      ["lib/locales/source-messages.json", JSON.stringify({ count: 1, messages: { "All done!": "完成！" } })],
      ["sidecar/pipi-daemon.mjs", "// daemon"],
    ]),
    ...manifests,
    extracted: { out: { count: 1, messages: { "All done!": "完成！" } } },
  }).filter((entry) => entry.rule === "INV-16");
  assert.equal(loud.length, 1);
  assert.match(loud[0].message, /exclamation/);
});

test("INV-17 catches a toast that no longer folds or caps", () => {
  fired("INV-17", "store/app.ts", "export function toast(tone, text) {}");
});

test("INV-18 catches an undeclared shadow, size or css var, and a version skew", () => {
  fired("INV-18", "views/Probe.tsx", 'const a = <View class="shadow-sparkle" />;');
  fired("INV-18", "views/Probe.tsx", 'const a = <View class="text-4xs" />;');
  fired("INV-18", "views/Probe.tsx", 'const a = <View style={{ color: "var(--nope)" }} />;');
  const skewed = lintRepo({ files: new Map([["views/Probe.tsx", "const a = 1;"]]), ...manifests, pkg: { ...manifests.pkg, version: "0.0.1" }, extracted: EMPTY_EXTRACT }).filter((entry) => entry.rule === "INV-18");
  assert.ok(skewed.some((entry) => /version/.test(entry.message)));
});

test("INV-19 catches a ghost tool in the read-only table and an unknown action", () => {
  const daemon = `const SESSION_TOOLS = [
  {
    name: "agents_list",
    description: "x",
  },
  {
    name: "session_read",
    description: "x",
  },
];
const TOOL_ANNOTATIONS = {
  agents_list: { readOnlyHint: true, destructiveHint: false },
  session_read: { readOnlyHint: true, destructiveHint: false },
};
const AUTOMATION_ACTIONS = new Set(["list", "events", "help"]);
`;
  const extension = `const READ_ONLY_TOOLS = new Set(["agents_list", "session_read", "triggers_list"]);\nconst READ_ONLY_AUTOMATION_ACTIONS = new Set(["list", "teleport"]);\n`;
  const files = new Map([
    ["lib/locales/source-messages.json", EMPTY_BASELINE],
    ["sidecar/pipi-daemon.mjs", daemon],
    ["sidecar/pipi-orchestrator-extension.mjs", extension],
  ]);
  const hits = lintRepo({ files, ...manifests, extracted: EMPTY_EXTRACT }).filter((entry) => entry.rule === "INV-19");
  assert.ok(hits.some((entry) => /triggers_list/.test(entry.message)), "the ghost tool was not caught");
  assert.ok(hits.some((entry) => /teleport/.test(entry.message)), "the unknown action was not caught");
});

test("INV-19 catches unregistered Super Agent tools and obsolete UI entry copy in capability docs", () => {
  const daemon = `const SESSION_TOOLS = [
  {
    name: "agents_list",
    description: "x",
  },
  {
    name: "calendar_sync",
    description: "x",
  },
];
const PERSONA_SESSION_TOOL_NAMES = ["agents_list", "calendar_sync"];
const AUTOMATIONS_HELP = \`Check your name pill at the top of the chat (⌘⇧I) or MEMORY.md.\`;
`;
  const capabilities = `export const PIPI_CAPABILITY_REGISTRY = Object.freeze([
  Object.freeze({
    id: "coding",
    tools: Object.freeze(["agents_list", "ghost_tool"]),
  }),
]);
export const CAPABILITIES_HELP = "Read MEMORY.md or press ⌘⇧I.";
`;
  const files = new Map([
    ["lib/locales/source-messages.json", EMPTY_BASELINE],
    ["sidecar/pipi-daemon.mjs", daemon],
    ["sidecar/pipi-capabilities.mjs", capabilities],
  ]);
  const hits = lintRepo({ files, ...manifests, extracted: EMPTY_EXTRACT }).filter((entry) => entry.rule === "INV-19");
  assert.ok(hits.some((entry) => /calendar_sync/.test(entry.message)), "unregistered Super Agent tool must fail");
  assert.ok(hits.some((entry) => /ghost_tool/.test(entry.message)), "ghost tool in registry must fail");
  assert.ok(hits.some((entry) => entry.file === "sidecar/pipi-capabilities.mjs" && /MEMORY\.md/.test(entry.message)), "obsolete MEMORY.md in capabilities must fail");
  assert.ok(hits.some((entry) => entry.file === "sidecar/pipi-capabilities.mjs" && /⌘⇧I/.test(entry.message)), "obsolete ⌘⇧I in capabilities must fail");
  assert.ok(hits.some((entry) => entry.file === "sidecar/pipi-daemon.mjs" && /⌘⇧I/.test(entry.message)), "obsolete ⌘⇧I in daemon help must fail");
});

test("INV-20 catches fold state keyed by sessionId", () => {
  fired("INV-20", "views/Rows.tsx", "const chosen = (id) => choices()[sessionId]?.[id];");
  fired("INV-20", "views/Rows.tsx", "const chosen = (id) => choices()[conversationKey()]?.[id];\nchoices.update((all) => ({ ...all, [sessionId]: {} }));");
  assert.equal(lint("INV-20", "views/Rows.tsx", "const chosen = (id) => choices()[conversationKey()]?.[id];").length, 0);
});

test("INV-21 catches a tooltip silenced on an icon that is not a close", () => {
  fired("INV-21", "views/Probe.tsx", 'const a = <IconButton icon="trash" label="Delete" tooltip={false} onPress={drop} />;');
  fired("INV-21", "ui/Probe.tsx", 'const a = <IconButton icon="plus" label="Add" tooltip={false} onPress={add} />;');
  // The documented exception: a self-evident close `×`.
  assert.equal(lint("INV-21", "views/Probe.tsx", 'const a = <IconButton icon="x" label="Close" tooltip={false} onPress={close} />;').length, 0);
  // An icon button left to its own label keeps its tooltip.
  assert.equal(lint("INV-21", "views/Probe.tsx", 'const a = <IconButton icon="trash" label="Delete" onPress={drop} />;').length, 0);
});

test("INV-22 catches a timer and an unkeyed row list inside a floating layer's surface", () => {
  const surface = (body) => `const a = <FloatingLayer open={open()}>{null}</FloatingLayer>;\n${body}`;
  fired("INV-22", "views/Probe.tsx", surface("const timer = setInterval(() => tick.set(Date.now()), 500);"));
  fired("INV-22", "views/Probe.tsx", surface("const rows = <Each of={props.rows}>{row}</Each>;"));
  fired("INV-22", "views/Probe.tsx", surface("const rows = <Each of={data().items}>{row}</Each>;"));
  // Gated on the layer being open, and a key on rows with identity, both pass.
  assert.equal(lint("INV-22", "views/Probe.tsx", surface("if (open()) timer = setInterval(tick, 500);")).length, 0);
  assert.equal(lint("INV-22", "views/Probe.tsx", surface("const rows = <Each of={props.rows} key={(row) => row.id}>{row}</Each>;")).length, 0);
  // A tuple or a primitive list the file declares itself is keyed by value.
  assert.equal(lint("INV-22", "views/Probe.tsx", surface("const rows = <Each of={DAYS}>{row}</Each>;")).length, 0);
  // A file that renders no layer is not this rule's subject.
  assert.equal(lint("INV-22", "views/Probe.tsx", "const timer = setInterval(tick, 500);").length, 0);
});

test("the real tree is clean — every rule, zero false positives", () => {  const project = loadProject(root);
  const found = lintRepo(project);
  assert.deepEqual(
    found.map((entry) => `${entry.file}:${entry.line} [${entry.rule}] ${entry.message}`),
    [],
  );
});
