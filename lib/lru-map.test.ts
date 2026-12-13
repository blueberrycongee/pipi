import { expect, test } from "nsh/test";
import { lruGet, lruSet } from "./lru-map";

test("bounded LRU reads refresh recency and writes evict the oldest key", () => {
  const rows = new Map<string, number>();
  lruSet(rows, "a", 1, 3);
  lruSet(rows, "b", 2, 3);
  lruSet(rows, "c", 3, 3);
  expect([...rows.keys()]).toEqual(["a", "b", "c"]);

  expect(lruGet(rows, "a")).toBe(1);
  lruSet(rows, "d", 4, 3);
  expect([...rows.keys()]).toEqual(["c", "a", "d"]);

  lruSet(rows, "a", 10, 3);
  lruSet(rows, "e", 5, 3);
  expect(rows.get("a")).toBe(10);
  expect([...rows.keys()]).toEqual(["d", "a", "e"]);
});
