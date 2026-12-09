import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExternalOrchestrationPrompt,
  buildMcpInstructions,
  buildPiOrchestrationInstructions,
  CAPABILITIES_HELP,
  PERSONA_MEDIA_GUIDANCE,
  PRESENT_FILES_DESCRIPTION,
} from "./pipi-capabilities.mjs";
import { codexExecArgs } from "./codex-app-server.mjs";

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

test("buildMcpInstructions returns compact role-scoped instructions and omits when disabled", () => {
  assert.equal(buildMcpInstructions({ allowAgentTools: false }), undefined);
  assert.equal(buildMcpInstructions({ persona: true, allowAgentTools: false }), undefined);

  const persona = buildMcpInstructions({ persona: true, allowAgentTools: true });
  const coding = buildMcpInstructions({ persona: false, external: false, allowAgentTools: true });
  const external = buildMcpInstructions({ external: true, allowAgentTools: true });

  for (const [label, text] of [
    ["persona", persona],
    ["coding", coding],
    ["external", external],
  ]) {
    assert.equal(typeof text, "string", `${label} instructions is a string`);
    assert.ok(Buffer.byteLength(text, "utf8") < 2500, `${label} instructions stay compact (< 2.5 KB), got ${Buffer.byteLength(text, "utf8")}`);
    assertRichMediaCoverage(text, `initialize.instructions (${label})`);
    assert.ok(text.includes("pipi://docs/capabilities"), `${label} references pipi://docs/capabilities`);
    assert.ok(text.includes("pipi://docs/orchestration"), `${label} references pipi://docs/orchestration`);
    assert.ok(text.includes("pipi://docs/automations"), `${label} references pipi://docs/automations`);
  }

  assert.ok(persona.includes("persona_create") && persona.includes("persona_update") && persona.includes("message_edit") && persona.includes("automations"));
  assert.ok(persona.includes("SQL-first memory") && persona.includes("`list`") && persona.includes("remember") && persona.includes("forget"), "persona instructions teach SQL-first memory");
  assert.ok(!coding.includes("message_edit") && !coding.includes("persona_create") && !coding.includes("SQL-first memory"), "coding role does not advertise Super Agent-only tools");
  assert.ok(external.includes("persona_create") && external.includes("automations") && !external.includes("message_edit"));
});

test("single-source capability texts cover all native pipi media and document surfaces", () => {
  assertRichMediaCoverage(PRESENT_FILES_DESCRIPTION, "PRESENT_FILES_DESCRIPTION");
  assertRichMediaCoverage(PERSONA_MEDIA_GUIDANCE, "PERSONA_MEDIA_GUIDANCE");
  assertRichMediaCoverage(CAPABILITIES_HELP, "CAPABILITIES_HELP");
  assertRichMediaCoverage(buildExternalOrchestrationPrompt(), "buildExternalOrchestrationPrompt");
  assertRichMediaCoverage(buildPiOrchestrationInstructions(), "buildPiOrchestrationInstructions");

  assert.ok(PRESENT_FILES_DESCRIPTION.includes("raw file path"), "present_files discourages printing raw paths alone");
  assert.ok(PERSONA_MEDIA_GUIDANCE.includes("raw file path"), "persona media guidance discourages printing raw paths alone");
  assert.ok(CAPABILITIES_HELP.includes("persona_create") && CAPABILITIES_HELP.includes("automations") && CAPABILITIES_HELP.includes("attachments"));
  assert.ok(CAPABILITIES_HELP.includes("SQL-first long-term memory") && CAPABILITIES_HELP.includes("`list` pages structured memories") && CAPABILITIES_HELP.includes("`forget` archives"), "capabilities guide documents the memory tool");
});

test("codexExecArgs injects developer_instructions before resume and stdin marker only when set", () => {
  const withoutInstr = codexExecArgs({ nativeThreadId: "thr_1", runtimeMode: "full-access" });
  assert.equal(withoutInstr.some((arg) => arg.includes("developer_instructions")), false);

  const prompt = buildExternalOrchestrationPrompt();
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
