import test from "node:test";
import assert from "node:assert/strict";
import {
  applyGroupMention,
  filterGroupMentionCandidates,
  findGroupMentions,
  formatLeadingGroupMention,
  groupMentionInsertToken,
  parseGroupMentions,
  readActiveGroupMention,
  resolveExplicitGroupMentions,
  splitGroupMentionSegments,
} from "./group-mentions.mjs";

const MEMBERS = [
  { personaId: "default", title: "Pip" },
  { personaId: "nsh", title: "nsh" },
  { personaId: "nsh-architect", title: "nsh 架构师" },
  { personaId: "polar-loop-app", title: "Polar Loop App" },
  { personaId: "physio-scientist", title: "生理算法科学家" },
  { personaId: "elodie", title: "Élodie" },
];

test("longest-prefix group mention parsing covers spaces, tabs, overlap, CJK, Unicode case, and exclusions", () => {
  assert.deepEqual(parseGroupMentions("@Polar Loop App 帮我看下", MEMBERS), ["polar-loop-app"]);
  assert.deepEqual(parseGroupMentions("@nsh 架构师 帮我看下", MEMBERS), ["nsh-architect"]);
  assert.deepEqual(parseGroupMentions("@nsh  架构师 帮我看下", MEMBERS), ["nsh-architect"]);
  assert.deepEqual(parseGroupMentions("@nsh\t架构师 帮我看下", MEMBERS), ["nsh-architect"]);
  assert.deepEqual(parseGroupMentions("@nsh\n架构师 帮我看下", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("@nsh 帮我看下", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("@生理算法科学家，帮我看下", MEMBERS), ["physio-scientist"]);
  assert.deepEqual(parseGroupMentions("@生理算法科学家帮我看下", MEMBERS), ["physio-scientist"]);
  assert.deepEqual(parseGroupMentions("@Pip你好", MEMBERS), ["default"]);
  assert.deepEqual(parseGroupMentions("@élodie 帮我看下", MEMBERS), ["elodie"]);
  assert.deepEqual(parseGroupMentions("`@Pip` 请 @nsh 看", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("```js\n@Pip\n```\n请 @nsh 看", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("https://example.org/@Pip/42 请 @nsh 看", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("[@Pip](https://example.org/@Pip) 请 @nsh 看", MEMBERS), ["nsh"]);
  assert.deepEqual(parseGroupMentions("foo+@Pip.com foo@Pip.com a@Pip.com @Pipelines", MEMBERS), []);
  assert.deepEqual(parseGroupMentions("@nsh 架构师 然后 @Polar Loop App 再抄送 @nsh 架构师", MEMBERS), [
    "nsh-architect",
    "polar-loop-app",
  ]);
});

test("disambiguation, explicit mention resolution, highlights, and autocomplete stay aligned", () => {
  const dupMembers = [
    { personaId: "rev-a", title: "Reviewer" },
    { personaId: "rev-b", title: "Reviewer" },
    { personaId: "alpha", title: "beta" },
    { personaId: "beta", title: "Beta Agent" },
  ];
  assert.equal(groupMentionInsertToken(dupMembers[1], dupMembers), "rev-b");
  assert.equal(groupMentionInsertToken(dupMembers[2], dupMembers), "alpha");
  assert.deepEqual(parseGroupMentions("@beta 请看", dupMembers), ["beta"]);
  assert.deepEqual(resolveExplicitGroupMentions(["Reviewer"], dupMembers), []);
  assert.deepEqual(resolveExplicitGroupMentions(["nsh 研究员", "polar-loop-app"], MEMBERS), ["polar-loop-app"]);
  assert.deepEqual(resolveExplicitGroupMentions(["élodie"], MEMBERS), ["elodie"]);

  assert.deepEqual(splitGroupMentionSegments("`@Pip` 请 @nsh  架构师 查下 @Pipelines", MEMBERS), [
    { text: "`@Pip` 请 ", mention: false },
    { text: "@nsh  架构师", mention: true, personaId: "nsh-architect" },
    { text: " 查下 @Pipelines", mention: false },
  ]);
  assert.equal(formatLeadingGroupMention("@Polar Loop App 请看下", MEMBERS), "**@Polar Loop App** 请看下");
  assert.equal(findGroupMentions("@élodie", MEMBERS)[0]?.personaId, "elodie");
  const trigger = readActiveGroupMention("@Polar L 帮我看下", 8);
  assert.deepEqual(trigger, { start: 0, end: 8, query: "Polar L" });
  assert.deepEqual(filterGroupMentionCandidates(MEMBERS, "Polar\t").map((m) => m.personaId), ["polar-loop-app"]);
  assert.deepEqual(applyGroupMention("@Polar L 帮我看下", trigger, "Polar Loop App"), {
    text: "@Polar Loop App 帮我看下",
    caret: 16,
    dismissedKey: "0:Polar Loop App ",
  });
});
