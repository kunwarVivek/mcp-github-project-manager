import { describe, expect, it } from "vitest";
import { applyPatch, PatchError } from "../../../../ui/src/lib/jsonpatch";

describe("dashboard JSON Patch", () => {
  const doc = { fleet: { agents: [{ id: "a" }, { id: "b" }], used: 10 }, "a/b": 1, "m~n": 2 };

  it("applies server deltas without mutating the previous state", () => {
    const next = applyPatch(doc, [
      { op: "replace", path: "/fleet/used", value: 20 },
      { op: "add", path: "/fleet/agents/-", value: { id: "c" } },
      { op: "remove", path: "/fleet/agents/0" },
    ]);
    expect(next.fleet).toEqual({ agents: [{ id: "b" }, { id: "c" }], used: 20 });
    expect(doc.fleet.used).toBe(10);
    expect(doc.fleet.agents).toHaveLength(2);
  });

  it("decodes escaped pointer tokens", () => {
    const next = applyPatch(doc, [
      { op: "replace", path: "/a~1b", value: 9 },
      { op: "replace", path: "/m~0n", value: 8 },
    ]);
    expect(next).toMatchObject({ "a/b": 9, "m~n": 8 });
  });

  it("inserts into an array at an index and moves values", () => {
    const next = applyPatch(doc, [
      { op: "add", path: "/fleet/agents/1", value: { id: "x" } },
      { op: "move", from: "/fleet/agents/0", path: "/fleet/agents/2" },
    ]);
    expect(next.fleet.agents.map((a) => a.id)).toEqual(["x", "b", "a"]);
  });

  it("rejects a delta that does not fit the state instead of half-applying it", () => {
    expect(() =>
      applyPatch(doc, [
        { op: "replace", path: "/fleet/used", value: 1 },
        { op: "replace", path: "/fleet/missing", value: 1 },
      ])
    ).toThrow(PatchError);
    expect(() => applyPatch(doc, [{ op: "remove", path: "/fleet/agents/7" }])).toThrow(PatchError);
    expect(() => applyPatch(doc, [{ op: "test", path: "/fleet/used", value: 11 }])).toThrow(
      PatchError
    );
  });

  it("refuses prototype-polluting keys", () => {
    expect(() => applyPatch({}, [{ op: "add", path: "/__proto__/x", value: 1 }])).toThrow(
      PatchError
    );
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
