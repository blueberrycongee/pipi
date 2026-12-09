import { expect, test } from "nsh/test";
import { language, setLanguage } from "./store/prefs";
import { autoGroupName, filterOptions, MAX_GROUP_MEMBERS, primaryAction } from "./views/create-sheet-model";

test("autoGroupName reads one name, two names, and a larger group", () => {
  expect(autoGroupName([])).toBe("");
  expect(autoGroupName(["  "])).toBe("");
  expect(autoGroupName(["Pip"])).toBe("Pip");
  expect(autoGroupName(["Pip", "Researcher"])).toBe("Pip and Researcher");
  expect(autoGroupName(["Pip", "Researcher", "Writer"])).toBe("Pip, Researcher and 1 more");
  expect(autoGroupName(["A", "B", "C", "D", "E"])).toBe("A, B and 3 more");
  expect(autoGroupName(["Pip", "  ", "Writer"])).toBe("Pip and Writer");

  const prev = language();
  setLanguage("zh");
  try {
    expect(autoGroupName(["Pip", "移动与多端"])).toBe("Pip 和 移动与多端");
    expect(autoGroupName(["Pip", "移动与多端", "多语言工坊"])).toBe("Pip、移动与多端 及另外 1 人");
  } finally {
    setLanguage(prev);
  }
});

test("autoGroupName never exceeds the daemon's 80-character group name", () => {
  const long = "x".repeat(120);
  const name = autoGroupName([long, long]);
  expect(name.length).toBe(80);
  expect(autoGroupName([long]).length).toBe(80);
});

test("filterOptions matches names and blurbs, and keeps everything for an empty query", () => {
  const presets = [
    { id: "repo-auditor", name: "Bug Hunter", blurb: "Watches code changes" },
    { id: "tech-radar", name: "Tech Radar", blurb: "Daily tech signal" },
  ];
  const agents = [
    { id: "default", name: "Pip", blurb: "" },
    { id: "researcher", name: "Researcher", blurb: "Finds sources" },
  ];

  expect(filterOptions("", presets, agents)).toEqual({ presets, agents });
  expect(filterOptions("  ", presets, agents).presets.length).toBe(2);
  expect(filterOptions("radar", presets, agents).presets.map((row) => row.id)).toEqual(["tech-radar"]);
  expect(filterOptions("code", presets, agents).presets.map((row) => row.id)).toEqual(["repo-auditor"]);
  expect(filterOptions("SOURCES", presets, agents).agents.map((row) => row.id)).toEqual(["researcher"]);
  expect(filterOptions("nothing", presets, agents)).toEqual({ presets: [], agents: [] });
});

test("primaryAction is decided by the number of chips alone", () => {
  expect(primaryAction([])).toBe("continue");
  expect(primaryAction(["pip"])).toBe("chat");
  expect(primaryAction(["pip", "researcher"])).toBe("group");
  expect(primaryAction(new Array(MAX_GROUP_MEMBERS).fill("id"))).toBe("group");
});
