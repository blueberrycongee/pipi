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
  const rows = [row("a"), row("b", "media"), row("c", "actions")];
  const change = pipFollowChange(rows, [...rows]);
  expect(change.firstIndex).toBe(-1);
  expect(change.added).toEqual([]);
  expect(change.changed).toEqual([]);
});

test("media and action rows landing inside the transcript are additions", () => {
  const oldA = row("a");
  const user = row("u", "user");
  const media = row("m", "media");
  const actions = row("s", "actions");
  const change = pipFollowChange([oldA, user], [oldA, media, actions, user]);

  expect(change.firstIndex).toBe(1);
  expect(change.added).toEqual([
    { index: 1, row: media },
    { index: 2, row: actions },
  ]);
});

test("a dispatch flipping the landed bubble's receipt is receipt-only; a failure or new content is not", () => {
  const above = row("a");
  const sent = { id: "u", kind: "user", text: "hi", images: 0, burst: "burst-1", sms: { first: true, last: true, receipt: "delivered" } };
  const read = { ...sent, deliveryState: "sending", deliveryPayload: { text: "hi" }, sms: { first: true, last: true, receipt: "read" } };
  expect(pipFollowChange([above, sent], [above, read]).receiptOnly).toBe(true);

  const failed = { ...sent, deliveryState: "failed", sms: { first: true, last: true, receipt: "failed" } };
  expect(pipFollowChange([above, sent], [above, failed]).receiptOnly).toBe(false);
  const edited = { ...read, text: "hi there" };
  expect(pipFollowChange([above, sent], [above, edited]).receiptOnly).toBe(false);
  const receiptGone = { ...sent, sms: { first: true, last: true } };
  expect(pipFollowChange([above, sent], [above, receiptGone]).receiptOnly).toBe(false);
  expect(pipFollowChange([above, sent], [above, read, row("p")]).receiptOnly).toBe(false);
  expect(pipFollowChange([above, sent], [above, sent]).receiptOnly).toBe(false);
});
