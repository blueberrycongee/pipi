import { expect, test } from "nsh/test";
import { isSmsWaveRow, pipFollowChange, type PipFollowRow } from "./pip-follow";

const row = (id: string, kind = "pip-bubble"): PipFollowRow => ({ id, kind });

test("a concurrent reply inserted above the last row is a follow-relevant change", () => {
  const oldA = row("a");
  const user = row("u", "user");
  const before = [oldA, user];
  const inserted = row("p");
  const after = [oldA, inserted, user];

  const change = pipFollowChange(before, after);
  expect(change.firstIndex).toBe(1);
  expect(change.added).toEqual([{ index: 1, row: inserted }]);
  expect(change.changed).toEqual([]);
  expect(isSmsWaveRow(inserted)).toBe(true);
});

test("an edit replacing a row under the same id is a follow-relevant change", () => {
  const oldA = row("a");
  const oldB = row("b");
  const edited = row("b");
  const change = pipFollowChange([oldA, oldB], [oldA, edited]);

  expect(change.firstIndex).toBe(1);
  expect(change.added).toEqual([]);
  expect(change.changed).toEqual([{ index: 1, row: edited }]);
});

test("unchanged rows keep identity and produce no follow work", () => {
  const rows = [row("a"), row("b", "media"), row("c", "pip-footer")];
  const change = pipFollowChange(rows, [...rows]);
  expect(change.firstIndex).toBe(-1);
  expect(change.added).toEqual([]);
  expect(change.changed).toEqual([]);
});

test("media and footer rows landing inside the transcript are additions", () => {
  const oldA = row("a");
  const user = row("u", "user");
  const media = row("m", "media");
  const footer = row("s", "pip-footer");
  const change = pipFollowChange([oldA, user], [oldA, media, footer, user]);

  expect(change.firstIndex).toBe(1);
  expect(change.added).toEqual([
    { index: 1, row: media },
    { index: 2, row: footer },
  ]);
});
