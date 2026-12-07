import { describe, expect, it } from "vitest";
import { applyJsonPatch, diffJson, type JsonValue } from "../../../../domain/dashboard/json-patch";

const roundTrip = (from: JsonValue, to: JsonValue): void => {
  expect(applyJsonPatch(from, diffJson(from, to))).toEqual(to);
};

describe("diffJson / applyJsonPatch", () => {
  it("is empty for deeply equal documents, so an unchanged dashboard sends nothing", () => {
    const doc = { a: [1, { b: null }], c: "x" };
    expect(diffJson(doc, structuredClone(doc))).toEqual([]);
  });

  it("turns the old document into the new one across nested objects, arrays, nulls and type changes", () => {
    roundTrip({ a: 1, b: { c: [1, 2, 3], d: "x" } }, { a: 2, b: { c: [1, 9, 3, 4], e: true } });
    roundTrip({ a: [1, 2, 3, 4, 5] }, { a: [1, 2] });
    roundTrip({ a: [] }, { a: [{ x: 1 }, { y: 2 }] });
    roundTrip({ a: null, b: { c: 1 } }, { a: { d: 1 }, b: [1] });
    roundTrip({ a: 1 }, { a: 1, b: [] });
  });

  it("removes array tail elements highest index first so every index is valid when applied", () => {
    const ops = diffJson({ a: [1, 2, 3, 4] }, { a: [1] });
    expect(ops).toEqual([
      { op: "remove", path: "/a/3" },
      { op: "remove", path: "/a/2" },
      { op: "remove", path: "/a/1" },
    ]);
  });

  it("escapes '/' and '~' in keys per RFC 6901", () => {
    const from = { "a/b": 1, "c~d": 2 };
    const to = { "a/b": 5, "c~d": 2 };
    expect(diffJson(from, to)).toEqual([{ op: "replace", path: "/a~1b", value: 5 }]);
    roundTrip({ "x/y": { "~": 1 } }, { "x/y": { "~": 2 } });
  });

  it("refuses to apply a patch whose path does not exist instead of silently diverging", () => {
    expect(() => applyJsonPatch({ a: 1 }, [{ op: "replace", path: "/b", value: 1 }])).toThrow();
    expect(() => applyJsonPatch({ a: [1] }, [{ op: "remove", path: "/a/5" }])).toThrow();
  });

  it("does not mutate the input document", () => {
    const from = { a: [1, 2] };
    applyJsonPatch(from, [{ op: "add", path: "/a/2", value: 3 }]);
    expect(from).toEqual({ a: [1, 2] });
  });
});
