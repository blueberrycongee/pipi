import { expect, test } from "nsh/test";
import {
  applyGroupMention,
  filterGroupMentionCandidates,
  findGroupMentions,
  formatLeadingGroupMention,
  groupMentionInsertToken,
  isAmbiguousGroupMemberTitle,
  parseGroupMentions,
  readActiveGroupMention,
  resolveExplicitGroupMentions,
  splitGroupMentionSegments,
  type GroupMentionMember,
} from "./group-mentions";

const MEMBERS: GroupMentionMember[] = [
  { personaId: "default", title: "Pip" },
  { personaId: "nsh", title: "nsh" },
  { personaId: "nsh-architect", title: "nsh 架构师" },
  { personaId: "polar-loop-app", title: "Polar Loop App" },
  { personaId: "physio-scientist", title: "生理算法科学家" },
  { personaId: "elodie", title: "Élodie" },
];

test("parseGroupMentions handles multi-word space names, multi-space/tab, and Unicode case folding", () => {
  expect(parseGroupMentions("@Polar Loop App 帮我看下", MEMBERS)).toEqual(["polar-loop-app"]);
  expect(parseGroupMentions("@polar loop app please check", MEMBERS)).toEqual(["polar-loop-app"]);
  expect(parseGroupMentions("@Polar Loop App帮我看下", MEMBERS)).toEqual(["polar-loop-app"]);
  expect(parseGroupMentions("@polar-loop-app check status", MEMBERS)).toEqual(["polar-loop-app"]);
  expect(parseGroupMentions("@nsh  架构师 帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
  expect(parseGroupMentions("@nsh\t架构师 帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
  expect(parseGroupMentions("@Polar   Loop\tApp 帮我看下", MEMBERS)).toEqual(["polar-loop-app"]);
  // Never crosses newlines.
  expect(parseGroupMentions("@nsh\n架构师 帮我看下", MEMBERS)).toEqual(["nsh"]);
  // Unicode case folding with exact UTF-16 spans.
  expect(parseGroupMentions("@élodie 帮我看下", MEMBERS)).toEqual(["elodie"]);
  expect(findGroupMentions("请 @élodie 和 @nsh  架构师 看下", MEMBERS)).toEqual([
    { start: 2, end: 9, text: "@élodie", personaId: "elodie" },
    { start: 12, end: 21, text: "@nsh  架构师", personaId: "nsh-architect" },
  ]);
});

test("parseGroupMentions resolves prefix-overlapping names via longest-prefix match", () => {
  expect(parseGroupMentions("@nsh 架构师 帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
  expect(parseGroupMentions("@nsh 架构师帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
  expect(parseGroupMentions("@nsh 架构师，帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
  expect(parseGroupMentions("@nsh 帮我看下", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("@nsh-architect 帮我看下", MEMBERS)).toEqual(["nsh-architect"]);
});

test("parseGroupMentions handles Chinese no-space and punctuation boundaries", () => {
  expect(parseGroupMentions("@生理算法科学家，帮我看下", MEMBERS)).toEqual(["physio-scientist"]);
  expect(parseGroupMentions("@生理算法科学家帮我看下", MEMBERS)).toEqual(["physio-scientist"]);
  expect(parseGroupMentions("请@生理算法科学家看下数据", MEMBERS)).toEqual(["physio-scientist"]);
  expect(parseGroupMentions("@Pip你好", MEMBERS)).toEqual(["default"]);
  expect(parseGroupMentions("@Pip，看下", MEMBERS)).toEqual(["default"]);
  expect(parseGroupMentions("@Pip:", MEMBERS)).toEqual(["default"]);
  expect(parseGroupMentions("(@Pip)", MEMBERS)).toEqual(["default"]);
});

test("parseGroupMentions skips code spans, fenced blocks, Markdown links, URLs, and email local-parts", () => {
  expect(parseGroupMentions("`@Pip` 请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("```ts\n// @Pip\n```\n请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("~~~\n@Pip\n~~~\n请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("[@Pip](https://example.org/@Pip/42) 请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("https://example.org/@Pip/42 请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("联系 foo+@Pip.com 或 foo-@Pip.com 或 foo.@Pip.com 或 foo%@Pip.com 请 @nsh 看", MEMBERS)).toEqual(["nsh"]);
  expect(parseGroupMentions("路径 /@Pip 或 \\@Pip 不命中", MEMBERS)).toEqual([]);
  expect(parseGroupMentions("联系 foo@Pip.com 或 a@Pip.com 或 café@Pip.com", MEMBERS)).toEqual([]);
  expect(parseGroupMentions("email user1@nsh.dev", MEMBERS)).toEqual([]);
  expect(parseGroupMentions("@Pipelines 挂了", MEMBERS)).toEqual([]);
  expect(parseGroupMentions("@Pip2 和 @Pip_bot 和 @élodies 不是成员", MEMBERS)).toEqual([]);
  expect(parseGroupMentions("@Polar Loop Apps 不应命中", MEMBERS)).toEqual([]);
});

test("parseGroupMentions preserves appearance order and deduplicates across multiple mentions", () => {
  expect(parseGroupMentions("@Polar Loop App 先看，然后 @nsh 架构师 评审，最后 @Polar Loop App 收尾", MEMBERS)).toEqual([
    "polar-loop-app",
    "nsh-architect",
  ]);
  expect(parseGroupMentions("@nsh 架构师 @nsh @Pip", MEMBERS)).toEqual(["nsh-architect", "nsh", "default"]);
  expect(parseGroupMentions("@生理算法科学家@Pip你好", MEMBERS)).toEqual(["physio-scientist", "default"]);
});

test("duplicate titles and title-vs-personaId collisions disambiguate consistently", () => {
  const duplicateMembers: GroupMentionMember[] = [
    { personaId: "rev-a", title: "Reviewer" },
    { personaId: "rev-b", title: "Reviewer" },
    { personaId: "alpha", title: "beta" },
    { personaId: "beta", title: "Beta Agent" },
  ];
  expect(isAmbiguousGroupMemberTitle(duplicateMembers[0], duplicateMembers)).toBe(true);
  expect(isAmbiguousGroupMemberTitle(duplicateMembers[1], duplicateMembers)).toBe(true);
  expect(isAmbiguousGroupMemberTitle(duplicateMembers[2], duplicateMembers)).toBe(true);
  expect(isAmbiguousGroupMemberTitle(duplicateMembers[3], duplicateMembers)).toBe(false);
  expect(groupMentionInsertToken(duplicateMembers[0], duplicateMembers)).toBe("rev-a");
  expect(groupMentionInsertToken(duplicateMembers[1], duplicateMembers)).toBe("rev-b");
  expect(groupMentionInsertToken(duplicateMembers[2], duplicateMembers)).toBe("alpha");
  expect(groupMentionInsertToken(duplicateMembers[3], duplicateMembers)).toBe("Beta Agent");

  // personaId always wins over another member's colliding title.
  expect(parseGroupMentions("@beta 请看下", duplicateMembers)).toEqual(["beta"]);

  // Selecting an ambiguous member inserts its unique personaId.
  const trigger = readActiveGroupMention("@Rev");
  expect(applyGroupMention("@Rev", trigger, duplicateMembers[1], duplicateMembers)).toEqual({
    text: "@rev-b ",
    caret: 7,
    dismissedKey: "0:rev-b ",
  });

  // Explicit mentions reject ambiguous duplicate titles and never guess lossy slugs.
  expect(resolveExplicitGroupMentions(["Reviewer"], duplicateMembers)).toEqual([]);
  expect(resolveExplicitGroupMentions(["rev-b"], duplicateMembers)).toEqual(["rev-b"]);
  expect(resolveExplicitGroupMentions(["Beta Agent"], duplicateMembers)).toEqual(["beta"]);
  expect(resolveExplicitGroupMentions(["nsh 研究员", "polar-loop-app"], MEMBERS)).toEqual(["polar-loop-app"]);
  expect(resolveExplicitGroupMentions(["élodie", "Polar  Loop\tApp"], MEMBERS)).toEqual(["elodie", "polar-loop-app"]);
});

test("splitGroupMentionSegments highlights exact mention spans matching routing targets", () => {
  expect(splitGroupMentionSegments("@Polar Loop App 帮我看下", MEMBERS)).toEqual([
    { text: "@Polar Loop App", mention: true, personaId: "polar-loop-app" },
    { text: " 帮我看下", mention: false },
  ]);
  expect(splitGroupMentionSegments("`@Pip` 和 https://example.org/@Pip/42 请 @nsh  架构师 看下", MEMBERS)).toEqual([
    { text: "`@Pip` 和 https://example.org/@Pip/42 请 ", mention: false },
    { text: "@nsh  架构师", mention: true, personaId: "nsh-architect" },
    { text: " 看下", mention: false },
  ]);
  expect(splitGroupMentionSegments("@LegacyBot 请看下", MEMBERS, ["LegacyBot"])).toEqual([
    { text: "@LegacyBot", mention: true },
    { text: " 请看下", mention: false },
  ]);
});

test("formatLeadingGroupMention bolds multi-word, prefix-overlapping, and CJK leading mentions", () => {
  expect(formatLeadingGroupMention("@Polar Loop App 请检查", MEMBERS)).toBe("**@Polar Loop App** 请检查");
  expect(formatLeadingGroupMention("@nsh  架构师，帮我看下", MEMBERS)).toBe("**@nsh  架构师**，帮我看下");
  expect(formatLeadingGroupMention("@生理算法科学家帮我看下", MEMBERS)).toBe("**@生理算法科学家**帮我看下");
  expect(formatLeadingGroupMention("@Pipelines 请忽略", MEMBERS)).toBe("@Pipelines 请忽略");
});

test("composer autocomplete helpers handle mid-text caret, multi-space/tab, Unicode case, and exclusions", () => {
  expect(readActiveGroupMention("@Polar L")).toEqual({ start: 0, end: 8, query: "Polar L" });
  expect(readActiveGroupMention("@Polar L 帮我看下", 8)).toEqual({ start: 0, end: 8, query: "Polar L" });
  expect(readActiveGroupMention("你好@生理")).toEqual({ start: 2, end: 5, query: "生理" });
  expect(readActiveGroupMention("@Pip 请看 @nsh 架")).toEqual({ start: 8, end: 14, query: "nsh 架" });
  expect(readActiveGroupMention("foo@Pip")).toBeNull();
  expect(readActiveGroupMention("foo+@Pip")).toBeNull();
  expect(readActiveGroupMention("`@Pip")).toBeNull();
  expect(readActiveGroupMention("https://example.org/@Pip")).toBeNull();
  expect(readActiveGroupMention("```\n@Pip")).toBeNull();
  expect(readActiveGroupMention("@Polar\n下一行")).toBeNull();

  expect(filterGroupMentionCandidates(MEMBERS, "Polar\tL").map((m) => m.personaId)).toEqual(["polar-loop-app"]);
  expect(filterGroupMentionCandidates(MEMBERS, "nsh  架").map((m) => m.personaId)).toEqual(["nsh-architect"]);
  expect(filterGroupMentionCandidates(MEMBERS, "élodie").map((m) => m.personaId)).toEqual(["elodie"]);
  expect(filterGroupMentionCandidates(MEMBERS, "Pip ").map((m) => m.personaId)).toEqual([]);

  const midTrigger = readActiveGroupMention("@Polar L 帮我看下", 8);
  expect(applyGroupMention("@Polar L 帮我看下", midTrigger, "Polar Loop App")).toEqual({
    text: "@Polar Loop App 帮我看下",
    caret: 16,
    dismissedKey: "0:Polar Loop App ",
  });
});
