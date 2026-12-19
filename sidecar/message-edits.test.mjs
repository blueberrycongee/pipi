import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { appendEdit, editableMessage, editedMessage, editsPath, editSnapshot, messageKey, readEdits, silentEditReply, stripRunawayProtocolShell, stripSilentProtocol, visibleEditVersions } from "./message-edits.mjs";

const answer = (text, timestamp = 2) => ({ role: "assistant", content: [{ type: "text", text }], timestamp, stopReason: "stop" });
const user = (content, timestamp = 1) => ({ role: "user", content, timestamp });

test("edits replay append-only with original and every timestamp, without touching engine history", (t) => {
  const dir = tempDir("pipi-edits-");
  t.mock.property(process, "env", { ...process.env, PIPI_HOME: path.join(dir, "pipi") });
  const file = path.join(dir, "session.jsonl");
  const original = answer("original\u2028text");
  fs.writeFileSync(file, JSON.stringify(original));
  for (let i = 0; i < 8; i++) appendEdit(file, original, `version ${i}`, 10 + i, 5, 4);
  const edits = readEdits(file);
  const updated = editedMessage(original, edits);
  assert.equal(updated.editKey, messageKey(original));
  assert.equal(updated.versions.length, 9);
  assert.deepEqual(updated.versions[0], { content: "original\u2028text", at: 2 });
  assert.equal(updated.content[0].text, "version 7");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(original));
  assert.equal(fs.existsSync(`${file}.pipi-edits.jsonl`), false);
  assert.deepEqual(editedMessage(original, readEdits(file)), updated);
  assert.deepEqual(editedMessage(answer("different", 2), edits).versions, undefined);
});

test("only the last completed answer after a real user is editable, deliveries do not cut it off", () => {
  const a = answer("summary");
  assert.equal(editableMessage([user("hi"), a]), a);
  assert.equal(editableMessage([user("hi"), a, user('<pipi-message from="child" title="Worker" agent="ACP" status="idle">done</pipi-message>', 3)]), a);
  assert.equal(editableMessage([user("hi"), a, user("new question", 3)]), undefined);
  assert.equal(editableMessage([user("hi"), a, user('<pipi-message from="user" title="you" agent="you" status="idle">new question</pipi-message>', 3)]), undefined);
  assert.equal(editableMessage([user("hi"), a, user("new question", 3), { ...answer("draft", 4), stopReason: "pending" }]), undefined);
  assert.equal(editableMessage([user("hi"), a, answer("new answer", 4)]).timestamp, 4);
});

test("silent edit turns replay without confirmation text; protocol markers never survive later user turns", () => {
  const a = answer("old");
  const edits = [{ type: "message_edit", key: messageKey(a), original: "old", originalAt: 2, content: "new", at: 6, turnAt: 5, userAt: 4 }];
  const messages = [user("hi"), a, user('<pipi-message from="child" title="Worker" agent="ACP" status="idle">done</pipi-message>', 4), answer("[edited]", 5), answer("extra", 7), user("next", 8), answer("[edited]", 9)];
  const replay = editSnapshot(messages, edits);
  assert.equal(replay[1].content[0].text, "new");
  assert.equal(replay[3].content[0].text, "");
  assert.equal(replay[3].silentEdit, true);
  assert.equal(replay[4].content[0].text, "extra");
  assert.equal(replay[4].silentEdit, undefined);
  assert.equal(replay[6].content[0].text, "");
});

test("merged engine messages retain process text, and a silent tool turn is never the editable answer", () => {
  const original = { ...answer(""), content: [{ type: "text", text: "Checking." }, { type: "toolCall", id: "t", name: "read", arguments: {} }, { type: "text", text: "The answer." }] };
  const edits = [{ key: messageKey(original), original: "The answer.", originalAt: 2, content: "Updated answer.", at: 6 }];
  const updated = editedMessage(original, edits);
  assert.equal(updated.content[0].text, "Checking.");
  assert.equal(updated.content[2].text, "Updated answer.");
  const silent = { ...answer("", 5), content: [{ type: "text", text: "Updating." }, { type: "toolCall", name: "message_edit" }, { type: "text", text: "<no-reply/>" }] };
  assert.equal(editableMessage([user("hi"), original, silent]), original);
});

test("a torn journal tail does not consume the next acknowledged edit", (t) => {
  const dir = tempDir("pipi-edits-torn-");
  t.mock.property(process, "env", { ...process.env, PIPI_HOME: path.join(dir, "pipi") });
  const file = path.join(dir, "session.jsonl");
  const original = answer("original");
  appendEdit(file, original, "first", 3);
  fs.appendFileSync(editsPath(file), '{"type":"message_');
  appendEdit(file, original, "second", 4);
  assert.equal(readEdits(file).length, 2);
  assert.equal(editedMessage(original, readEdits(file)).versions.length, 3);
});

const runawayShell = `<no-reply/>
user
<USER_REQUEST>
<pipi-message from="s_fe4b962a" title="pipi" agent="Antigravity" status="idle">
修复「已编辑」历史气泡中出现协议尾巴的问题
</pipi-message>
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-11-29T01:10:02+08:00.
</ADDITIONAL_METADATA>`;
const bareRunawayShell = runawayShell.replace(/^<no-reply\/>\nuser\n/, "");
const noisySilentOpening = "<no-reply/> Хочу\nthought\n(Wait — keep response strictly empty/protocol marker on future turns; this turn is done.)\n";

test("a silent marker followed by a runaway USER_REQUEST shell stays a silent edit reply", () => {
  assert.equal(silentEditReply(runawayShell), true);
  assert.equal(silentEditReply(runawayShell.replace("<no-reply/>", "[edited]")), true);
  assert.equal(silentEditReply(runawayShell.replace("user\n", "")), true);
  assert.equal(silentEditReply("<no-reply/>\nuser\n<USER_REQUEST>unfinished"), true);

  const original = answer("summary", 2);
  const corrupted = answer(runawayShell, 5);
  assert.equal(editableMessage([user("hi"), original, corrupted]), original);

  const edits = [{ type: "message_edit", key: messageKey(original), original: "summary", originalAt: 2, content: "updated", at: 6, turnAt: 5, userAt: 1 }];
  const replay = editSnapshot([user("hi"), original, corrupted], edits);
  assert.equal(replay[2].content[0].text, "");
  assert.equal(replay[2].silentEdit, true);
});

test("a noisy protocol opening is silent as a whole while fenced and mid-prose mentions survive", () => {
  assert.equal(stripSilentProtocol(noisySilentOpening), "");
  assert.equal(silentEditReply(noisySilentOpening), true);
  assert.deepEqual(visibleEditVersions([{ content: noisySilentOpening, at: 3 }]), []);

  const editedNoise = noisySilentOpening.replace("<no-reply/>", "[edited]");
  assert.equal(stripSilentProtocol(editedNoise), "");
  assert.equal(silentEditReply(editedNoise), true);

  const replay = editSnapshot([user("hi"), answer(noisySilentOpening, 2)], []);
  assert.equal(replay[1].content[0].text, "");

  const inline = "正文中间提到 <no-reply/> 只是讨论它。";
  assert.equal(stripSilentProtocol(inline), inline);
  const midMessage = `第一段。

${inline}

第二段。`;
  assert.equal(stripSilentProtocol(midMessage), midMessage);

  const fenced = "```xml\n<no-reply/>\n```";
  const noisyFenced = `\`\`\`xml
${noisySilentOpening}\`\`\``;
  const bareFenced = "```\n<no-reply/>\n```";
  assert.equal(stripSilentProtocol(fenced), fenced);
  assert.equal(stripSilentProtocol(noisyFenced), noisyFenced);
  assert.equal(stripSilentProtocol(bareFenced), bareFenced);
});

test("standalone protocol endings strip in every persona replay position, while inline and fenced mentions survive", () => {
  assert.equal(stripSilentProtocol("<no-reply/>"), "");
  assert.equal(stripSilentProtocol("  <no-reply />  "), "");
  assert.equal(stripSilentProtocol("<no-reply\n/>"), "");
  assert.equal(stripSilentProtocol("`<no-reply/>`"), "");
  assert.equal(stripSilentProtocol("``<no-reply/>``"), "");
  assert.equal(stripSilentProtocol("[edited]"), "");
  assert.equal(stripSilentProtocol("<no-reply>"), "");
  assert.equal(stripSilentProtocol("<pipi-noop>"), "");
  assert.equal(stripSilentProtocol("<pipi-noop/>"), "");
  assert.equal(stripSilentProtocol("\u200b"), "");
  assert.equal(stripSilentProtocol("\ufeff"), "");
  assert.equal(stripSilentProtocol("\u200b<no-reply>\ufeff"), "");
  assert.equal(stripSilentProtocol("\u200b<no-\u200breply>\ufeff"), "");
  assert.equal(stripSilentProtocol("<no-reply/>\n\n<no-reply />"), "");
  assert.equal(stripSilentProtocol("记住了。\n\n<no-reply/>\n"), "记住了。");
  assert.equal(stripSilentProtocol("第一段\n<no-reply/>\n\n第二段"), "第一段\n\n第二段");
  assert.equal(stripSilentProtocol("Done <no-reply/>"), "Done <no-reply/>");
  assert.equal(silentEditReply("<no-reply />"), true);
  assert.equal(silentEditReply("<no-reply>"), true);
  assert.equal(silentEditReply("<pipi-noop>"), true);
  assert.equal(silentEditReply("<pipi-noop/>"), true);
  assert.equal(silentEditReply("\u200b"), true);
  assert.equal(silentEditReply("\u200b<no-reply>\ufeff"), true);
  assert.equal(silentEditReply("\u200b<no-\u200breply>\ufeff"), true);
  assert.equal(silentEditReply("`<no-reply/>`"), true);
  assert.equal(silentEditReply("Done <no-reply/>"), false);
  const fenced = "```xml\n<no-reply/>\n```";
  assert.equal(stripSilentProtocol(fenced), fenced);

  const replay = editSnapshot([user("hi"), answer("`<no-reply/>`", 2)], []);
  assert.equal(replay[1].content[0].text, "");

  // Outside a persona the characters have no protocol meaning: file reads that
  // opt out of protocol stripping keep them exactly as the engine said them.
  const nonPersona = editSnapshot([user("hi"), answer("<no-reply/>", 2)], [], false);
  assert.equal(nonPersona[1].content[0].text, "<no-reply/>");
});

test("protocol shell pollution strips from messages and garbage versions drop out of edit history", () => {
  const original = answer(runawayShell);
  const edits = [
    { type: "message_edit", key: messageKey(original), original: runawayShell, originalAt: 2, content: "first clean version", at: 5 },
    { type: "message_edit", key: messageKey(original), original: runawayShell, originalAt: 2, content: "latest clean version", at: 6 },
  ];
  const updated = editedMessage(original, edits);
  assert.equal(updated.content[0].text, "latest clean version");
  assert.deepEqual(updated.versions, [
    { content: "first clean version", at: 5 },
    { content: "latest clean version", at: 6 },
  ]);
  const allGarbage = editedMessage(original, [{ type: "message_edit", key: messageKey(original), original: runawayShell, originalAt: 2, content: bareRunawayShell, at: 5 }]);
  assert.equal(allGarbage.versions, undefined);
  assert.equal(allGarbage.content[0].text, "");

  const polluted = `useful answer\n\n${bareRunawayShell}`;
  assert.equal(stripRunawayProtocolShell(polluted), "useful answer");
  assert.equal(stripRunawayProtocolShell(`tell the user\n${bareRunawayShell}`), "tell the user");
  assert.equal(stripRunawayProtocolShell(`before\n${bareRunawayShell}\nafter`), "before\nafter");
  assert.equal(stripRunawayProtocolShell(`before\n\n${bareRunawayShell}\n\nafter`), "before\n\nafter");
  assert.deepEqual(visibleEditVersions([
    { content: polluted, at: 1 },
    { content: bareRunawayShell, at: 2 },
    { content: "next clean version", at: 3 },
  ]), [
    { content: "useful answer", at: 1 },
    { content: "next clean version", at: 3 },
  ]);

  const snapshot = editSnapshot([user("hi"), answer(polluted, 2)], []);
  assert.equal(snapshot[1].content[0].text, "useful answer");

  const xmlDiscussion = "Discuss `<USER_REQUEST>` and `</pipi-message>` without the full shell, plus <div>HTML</div>.";
  const incompleteShell = "<USER_REQUEST>\n<pipi-message>discussion only";
  const xmlCode = "```xml\n<USER_REQUEST>example</USER_REQUEST>\n```";
  const fencedShell = `\`\`\`xml\n${bareRunawayShell}\n\`\`\``;
  assert.equal(stripRunawayProtocolShell(xmlDiscussion), xmlDiscussion);
  assert.equal(stripRunawayProtocolShell(incompleteShell), incompleteShell);
  assert.equal(stripRunawayProtocolShell(xmlCode), xmlCode);
  assert.equal(stripRunawayProtocolShell(fencedShell), fencedShell);
});
