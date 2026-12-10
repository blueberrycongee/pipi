import { expect, test } from "nsh/test";
import { language, setLanguage } from "./store/prefs";
import { closeCreate, createChips, createSheetOpen, createSheetView, openCreate } from "./views/create-sheet";
import { autoGroupName, canCreateGroup, filterAgents, MAX_GROUP_MEMBERS } from "./views/create-sheet-model";

test("autoGroupName reads one name, two names, and a larger group", () => {
  expect(autoGroupName([])).toBe("");
  expect(autoGroupName(["  "])).toBe("");
  expect(autoGroupName(["Pip"])).toBe("Pip");
  expect(autoGroupName(["Pip", "Researcher"])).toBe("Pip and Researcher");
  expect(autoGroupName(["Pip", "Researcher", "Writer"])).toBe("Pip, Researcher, Writer");
  expect(autoGroupName(["A", "B", "C", "D", "E"])).toBe("A, B and 3 more");
  expect(autoGroupName(["Pip", "  ", "Writer"])).toBe("Pip and Writer");

  const prev = language();
  setLanguage("zh");
  try {
    expect(autoGroupName(["Pip", "移动与多端"])).toBe("Pip 和 移动与多端");
    expect(autoGroupName(["Pip", "移动与多端", "多语言工坊"])).toBe("Pip、移动与多端、多语言工坊");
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

test("filterAgents matches names and blurbs, and keeps everything for an empty query", () => {
  const agents = [
    { id: "default", name: "Pip", blurb: "" },
    { id: "researcher", name: "Researcher", blurb: "Finds sources" },
    { id: "designer", name: "Designer", blurb: "Visual craft" },
  ];

  expect(filterAgents("", agents)).toEqual(agents);
  expect(filterAgents("  ", agents).length).toBe(3);
  expect(filterAgents("SOURCES", agents).map((row) => row.id)).toEqual(["researcher"]);
  expect(filterAgents("design", agents).map((row) => row.id)).toEqual(["designer"]);
  expect(filterAgents("nothing", agents)).toEqual([]);
});

test("canCreateGroup requires at least two Super Agents", () => {
  expect(canCreateGroup(0)).toBe(false);
  expect(canCreateGroup(1)).toBe(false);
  expect(canCreateGroup(2)).toBe(true);
  expect(canCreateGroup(MAX_GROUP_MEMBERS)).toBe(true);
});

test("openCreate routes group intent and pre-selected chips straight to the group modal", () => {
  openCreate({ chips: ["researcher"] });
  expect(createSheetOpen()).toBe(true);
  expect(createSheetView()).toBe("group");
  expect(createChips()).toEqual(["researcher"]);

  openCreate({ intent: "group" });
  expect(createSheetView()).toBe("group");
  expect(createChips()).toEqual([]);

  openCreate();
  expect(createSheetView()).toBe("agent");
  closeCreate();
  expect(createSheetOpen()).toBe(false);
});
