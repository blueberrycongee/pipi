import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { daemonToolSurface } from "../scripts/check-agent-invariants.mjs";
import {
  availableCapabilities,
  buildCapabilitiesUpdateBlock,
  buildExternalOrchestrationPrompt,
  buildMcpInstructions,
  buildPiOrchestrationInstructions,
  CAPABILITIES_HELP,
  CAPABILITIES_VERSION,
  computeCapabilitiesVersion,
  OBSOLETE_CAPABILITY_COPY_RULES,
  PERSONA_MEDIA_GUIDANCE,
  PERSONA_SELF_DESCRIPTION_GUIDANCE,
  PIPI_CAPABILITY_REGISTRY,
  PRESENT_FILES_DESCRIPTION,
  renderCapabilitiesDoc,
} from "./pipi-capabilities.mjs";
import { codexExecArgs } from "./codex-app-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function assertRichMediaCoverage(text, label) {
  assert.match(text, /video|mp4/i, `${label} covers videos`);
  assert.match(text, /gif/i, `${label} covers animated GIFs`);
  assert.match(text, /image|png|webp/i, `${label} covers images`);
  assert.match(text, /audio|mp3|wav/i, `${label} covers audio`);
  assert.match(text, /pdf/i, `${label} covers PDFs`);
  assert.match(text, /file card/i, `${label} covers file cards`);
  assert.match(text, /\.md\b/i, `${label} covers Markdown .md documents`);
  assert.match(text, /document (?:card|tab)/i, `${label} covers native pipi document cards/tabs`);
  assert.match(text, /present_files/, `${label} names present_files`);
}

function assertNoObsoleteCopy(text, label) {
  for (const rule of OBSOLETE_CAPABILITY_COPY_RULES) {
    assert.equal(rule.pattern.test(text), false, `${label} must not contain obsolete copy (${rule.id}): ${rule.reason}`);
  }
}

test("PIPI_CAPABILITY_REGISTRY is structured, prunes by runtime switches, and aligns with every Super Agent SESSION_TOOL", () => {
  const daemonSource = fs.readFileSync(path.join(here, "pipi-daemon.mjs"), "utf8");
  const surface = daemonToolSurface(daemonSource);

  const ids = new Set();
  const coveredTools = new Set();
  for (const entry of PIPI_CAPABILITY_REGISTRY) {
    assert.ok(entry.id && !ids.has(entry.id), `duplicate or empty capability id: ${entry.id}`);
    ids.add(entry.id);
    assert.equal(typeof entry.title, "string");
    assert.equal(typeof entry.userSummary, "string");
    assert.ok(entry.userSummary.length > 15, `${entry.id} has plain-language userSummary`);
    assert.ok(Array.isArray(entry.examples) && entry.examples.length >= 1 && entry.examples.length <= 2, `${entry.id} has 1-2 examples`);
    assert.equal(typeof entry.appEntry, "string");
    assert.ok(entry.appEntry.length > 0, `${entry.id} has v0.3.0 appEntry`);
    assert.equal(typeof entry.availableWhen, "function");
    assert.ok(Array.isArray(entry.tools) && entry.tools.length > 0);
    for (const tool of entry.tools) coveredTools.add(tool);
    assertNoObsoleteCopy([entry.title, entry.userSummary, ...entry.examples, entry.appEntry].join("\n"), `registry:${entry.id}`);
  }

  for (const tool of surface.personaTools) {
    assert.ok(coveredTools.has(tool), `Super Agent tool "${tool}" from SESSION_TOOLS is missing in PIPI_CAPABILITY_REGISTRY`);
  }
  for (const tool of coveredTools) {
    assert.ok(surface.tools.includes(tool), `registry tool "${tool}" does not exist in SESSION_TOOLS`);
  }

  assert.deepEqual(availableCapabilities({ allowAgentTools: false, persona: true, mobileBeta: true }), []);
  const personaNoMesh = availableCapabilities({ persona: true, mobileBeta: false }).map((c) => c.id);
  assert.ok(personaNoMesh.includes("long-term-memory"));
  assert.ok(personaNoMesh.includes("automations-watches"));
  assert.ok(personaNoMesh.includes("super-agent-team"));
  assert.ok(!personaNoMesh.includes("multi-device-mesh"), "mesh capability stays hidden when mobileBeta is off");

  const personaWithMesh = availableCapabilities({ persona: true, mobileBeta: true }).map((c) => c.id);
  assert.ok(personaWithMesh.includes("multi-device-mesh"), "mesh capability appears when mobileBeta is on");

  const codingOnly = availableCapabilities({ persona: false, external: false, mobileBeta: false }).map((c) => c.id);
  assert.deepEqual(codingOnly, ["rich-media-delivery", "coding-delegation"]);
});

test("CAPABILITIES_VERSION is deterministic and automatically changes when capabilities or UI entries change", () => {
  assert.match(CAPABILITIES_VERSION, /^cap_[0-9a-f]{12}$/);
  assert.equal(computeCapabilitiesVersion(), CAPABILITIES_VERSION);

  const alteredEntry = PIPI_CAPABILITY_REGISTRY.map((entry, idx) =>
    idx === 0 ? { ...entry, appEntry: "Changed UI entry" } : entry,
  );
  assert.notEqual(computeCapabilitiesVersion(alteredEntry), CAPABILITIES_VERSION);

  const alteredGuidance = computeCapabilitiesVersion(PIPI_CAPABILITY_REGISTRY, `${PERSONA_SELF_DESCRIPTION_GUIDANCE} extra`);
  assert.notEqual(alteredGuidance, CAPABILITIES_VERSION);
});

test("buildMcpInstructions returns compact role-scoped instructions, teaches plain-language self-description, and omits when disabled", () => {
  assert.equal(buildMcpInstructions({ allowAgentTools: false }), undefined);
  assert.equal(buildMcpInstructions({ persona: true, allowAgentTools: false }), undefined);

  const persona = buildMcpInstructions({ persona: true, allowAgentTools: true });
  const personaMesh = buildMcpInstructions({ persona: true, allowAgentTools: true, mobileBeta: true });
  const coding = buildMcpInstructions({ persona: false, external: false, allowAgentTools: true });
  const external = buildMcpInstructions({ external: true, allowAgentTools: true });

  for (const [label, text] of [
    ["persona", persona],
    ["personaMesh", personaMesh],
    ["coding", coding],
    ["external", external],
  ]) {
    assert.equal(typeof text, "string", `${label} instructions is a string`);
    assert.ok(Buffer.byteLength(text, "utf8") < 2500, `${label} instructions stay compact (< 2.5 KB), got ${Buffer.byteLength(text, "utf8")}`);
    assertRichMediaCoverage(text, `initialize.instructions (${label})`);
    assertNoObsoleteCopy(text, `initialize.instructions (${label})`);
    assert.ok(text.includes("pipi://docs/capabilities"), `${label} references pipi://docs/capabilities`);
    assert.ok(text.includes("pipi://docs/orchestration"), `${label} references pipi://docs/orchestration`);
    assert.ok(text.includes("pipi://docs/automations"), `${label} references pipi://docs/automations`);
    assert.equal(text.includes("pipi_manage"), label === "persona" || label === "personaMesh");
  }

  assert.ok(persona.includes("persona_create") && persona.includes("persona_update") && persona.includes("message_edit") && persona.includes("automations"));
  assert.match(persona, /built-in schedule\/timer tool/i, "persona instructions warn against built-in schedule/timer tools");
  assert.ok(persona.includes("SQL-first memory") && persona.includes("`list`") && persona.includes("remember") && persona.includes("forget"), "persona instructions teach SQL-first memory");
  assert.ok(persona.includes("never auto-injected into child sessions"), "persona instructions clarify memory stays inside Super Agents");
  assert.ok(persona.includes("Sidebar → Automations") && persona.includes("Settings → Memory"), "persona instructions name real v0.3.0 UI entries");
  assert.ok(persona.includes('Answering "what can you do?"') && persona.includes("never expose internal tool names"), "persona instructions include Layer 3 self-description rule");
  assert.ok(personaMesh.includes("devices_list") && personaMesh.includes("Settings → Devices"));
  assert.ok(!persona.includes("devices_list"), "mesh guidance omitted when mobileBeta is false");
  assert.ok(!coding.includes("message_edit") && !coding.includes("persona_create") && !coding.includes("SQL-first memory"), "coding role does not advertise Super Agent-only tools");
  assert.ok(external.includes("persona_create") && external.includes("automations") && !external.includes("message_edit"));
});

test("renderCapabilitiesDoc dynamically reflects live engines, paired devices, skills, and v0.3.0 UI entries", () => {
  const doc = renderCapabilitiesDoc({
    persona: true,
    allowAgentTools: true,
    mobileBeta: true,
    availableAgents: [
      { id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, canOrchestrate: true },
      { id: "claude", name: "Claude Code", driver: "claude", available: true, enabled: true, canOrchestrate: true },
      { id: "codex", name: "Codex", driver: "codex", available: false, enabled: true, canOrchestrate: true },
    ],
    pairedDevices: [
      { id: "dev_self", name: "This Mac", self: true, online: true },
      { id: "dev_studio", name: "Mac Studio", self: false, online: true },
      { id: "dev_linux", name: "Build Box", self: false, online: false },
    ],
    skills: [{ name: "ego-browser" }],
  });

  assertRichMediaCoverage(doc, "renderCapabilitiesDoc");
  assertNoObsoleteCopy(doc, "renderCapabilitiesDoc");
  assert.ok(doc.includes(CAPABILITIES_VERSION));
  assert.ok(doc.includes("Pi (`pi`, can orchestrate), Claude Code (`claude`, can orchestrate)"));
  assert.ok(doc.includes("Unavailable / disabled engines**: Codex"));
  assert.ok(doc.includes("1/2 paired remote computer(s) online (Mac Studio)"));
  assert.ok(doc.includes("Available skills**: ego-browser"));
  assert.ok(doc.includes("Sidebar → Automations"));
  assert.ok(doc.includes("Settings → Memory"));
  assert.ok(doc.includes("Super Agent page → Identity → Persona & Rules"));
  assert.ok(doc.includes("How to answer “What can you do?”"));

  const offlineDoc = renderCapabilitiesDoc({
    persona: false,
    allowAgentTools: true,
    mobileBeta: false,
    availableAgents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, canOrchestrate: true }],
    pairedDevices: [],
  });
  assert.ok(offlineDoc.includes("Multi-device mesh**: disabled on this computer"));
  assert.equal(offlineDoc.includes("Long-term memory"), false, "coding role omits persona-only memory capability");
});

test("buildCapabilitiesUpdateBlock produces a compact, current upgrade refresh without obsolete UI paths", () => {
  const block = buildCapabilitiesUpdateBlock({
    previousVersion: "cap_000000000000",
    currentVersion: CAPABILITIES_VERSION,
    persona: true,
    mobileBeta: false,
    availableAgents: [{ id: "pi", name: "Pi", available: true, enabled: true }],
  });
  assert.ok(block.startsWith(`<pipi-capabilities-update from="cap_000000000000" to="${CAPABILITIES_VERSION}">`));
  assert.ok(block.endsWith("</pipi-capabilities-update>\n\n"));
  assert.ok(block.includes("Sidebar → Automations") && block.includes("Settings → Memory"));
  assert.ok(block.includes("Super Agent page → Identity → Persona & Rules"));
  assert.ok(block.includes("Ready coding engines right now: Pi."));
  assert.ok(block.includes("pipi_manage") && block.includes("args.action"));
  assert.match(block, /built-in `schedule`\/timer tool/i, "upgrade block warns against built-in schedule/timer tools");
  assert.match(block, /never expose internal tool names/i);
  assertNoObsoleteCopy(block, "buildCapabilitiesUpdateBlock");
  assert.ok(Buffer.byteLength(block, "utf8") < 2500, `incremental update block stays lightweight, got ${Buffer.byteLength(block, "utf8")}`);
});

test("single-source capability texts cover all native pipi media and document surfaces without obsolete UI paths", () => {
  assertRichMediaCoverage(PRESENT_FILES_DESCRIPTION, "PRESENT_FILES_DESCRIPTION");
  assertRichMediaCoverage(PERSONA_MEDIA_GUIDANCE, "PERSONA_MEDIA_GUIDANCE");
  assertRichMediaCoverage(CAPABILITIES_HELP, "CAPABILITIES_HELP");
  assertRichMediaCoverage(buildExternalOrchestrationPrompt({ persona: true }), "buildExternalOrchestrationPrompt");
  assertRichMediaCoverage(buildPiOrchestrationInstructions({ persona: true }), "buildPiOrchestrationInstructions");

  assertNoObsoleteCopy(PRESENT_FILES_DESCRIPTION, "PRESENT_FILES_DESCRIPTION");
  assertNoObsoleteCopy(PERSONA_MEDIA_GUIDANCE, "PERSONA_MEDIA_GUIDANCE");
  assertNoObsoleteCopy(PERSONA_SELF_DESCRIPTION_GUIDANCE, "PERSONA_SELF_DESCRIPTION_GUIDANCE");
  assertNoObsoleteCopy(CAPABILITIES_HELP, "CAPABILITIES_HELP");
  assertNoObsoleteCopy(buildExternalOrchestrationPrompt({ persona: true, mobileBeta: true }), "buildExternalOrchestrationPrompt");
  assertNoObsoleteCopy(buildPiOrchestrationInstructions({ persona: true, mobileBeta: true }), "buildPiOrchestrationInstructions");

  assert.ok(PRESENT_FILES_DESCRIPTION.includes("raw file path"), "present_files discourages printing raw paths alone");
  assert.ok(PERSONA_MEDIA_GUIDANCE.includes("raw file path"), "persona media guidance discourages printing raw paths alone");
  assert.ok(CAPABILITIES_HELP.includes("persona_create") && CAPABILITIES_HELP.includes("automations") && CAPABILITIES_HELP.includes("attachments"));
  assert.ok(CAPABILITIES_HELP.includes("SQL-first long-term memory") && CAPABILITIES_HELP.includes("`list` pages structured memories") && CAPABILITIES_HELP.includes("`forget` archives"), "capabilities guide documents the memory tool");
  assert.ok(CAPABILITIES_HELP.includes("never auto-injected into child sessions"), "capabilities guide clarifies memory stays inside Super Agents");
  assert.ok(buildExternalOrchestrationPrompt({ persona: true }).includes("Never expose internal tool names"));
  assert.ok(buildPiOrchestrationInstructions({ persona: true }).includes("Never expose internal tool names"));
  for (const build of [buildExternalOrchestrationPrompt, buildPiOrchestrationInstructions]) {
    assert.ok(build({ persona: true }).includes("pipi_manage"));
    assert.ok(!build({ persona: false }).includes("pipi_manage"));
  }
});

test("codexExecArgs injects developer_instructions before resume and stdin marker only when set", () => {
  const withoutInstr = codexExecArgs({ nativeThreadId: "thr_1", runtimeMode: "full-access" });
  assert.equal(withoutInstr.some((arg) => arg.includes("developer_instructions")), false);

  const prompt = buildExternalOrchestrationPrompt({ persona: true });
  const withInstr = codexExecArgs({
    nativeThreadId: "thr_1",
    runtimeMode: "auto-accept-edits",
    developerInstructions: prompt,
  });
  const cIdx = withInstr.findIndex((arg) => arg.startsWith("developer_instructions="));
  assert.ok(cIdx > 0, "developer_instructions config override emitted");
  assert.equal(withInstr[cIdx - 1], "-c");
  assert.ok(cIdx < withInstr.indexOf("resume"), "developer_instructions precedes resume <SESSION_ID>");
  assert.equal(withInstr.at(-1), "-");
  assert.equal(withInstr[cIdx], `developer_instructions=${JSON.stringify(prompt)}`);
});
