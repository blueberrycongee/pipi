import { expect, test } from "nsh/test";
import { structuralRowMaterializer } from "./structural-rows";

test("structural rows are real arrays with prototype-shared stable prefixes and immutable tails", () => {
  const a = { id: "a" };
  const b = { id: "b" };
  const tail1 = { id: "tail1" };
  const tail2 = { id: "tail2" };
  const materialize = structuralRowMaterializer<object>();

  const first = materialize(2, [a, b, tail1], 3);
  first[2] = tail1;
  expect(Array.isArray(first)).toBe(true);
  expect(first.length).toBe(3);
  expect(first[0]).toBe(a);
  expect(first[1]).toBe(b);
  expect(first[2]).toBe(tail1);
  expect(first.map((row) => row)).toEqual([a, b, tail1]);
  expect([...first]).toEqual([a, b, tail1]);

  // The old tail becomes stable prefix by appending to the shared base. That
  // must not mutate the previously published frame's tail slot or length.
  const second = materialize(3, first, 4);
  second[3] = tail2;
  expect(second.length).toBe(4);
  expect(second[0]).toBe(a);
  expect(second[1]).toBe(b);
  expect(second[2]).toBe(tail1);
  expect(second[3]).toBe(tail2);
  expect(first.length).toBe(3);
  expect(first[2]).toBe(tail1);
  expect(first[3]).toBeUndefined();

  // A backwards boundary is rebuilt rather than mutating the shared base that
  // earlier snapshots still depend on.
  const narrowed = materialize(1, second, 2);
  narrowed[1] = tail2;
  expect(narrowed[0]).toBe(a);
  expect(narrowed[1]).toBe(tail2);
  expect(second[1]).toBe(b);
  expect(second[2]).toBe(tail1);
});
