import { describe, expect, it } from "vitest";
import { specTools } from "../../../../../infrastructure/tools/compound/tools";

describe("destructive actions are previewable", () => {
  const destructive = specTools.flatMap((tool) =>
    tool.specs.filter((s) => s.effect === "destructive").map((spec) => ({ tool, spec }))
  );

  it("finds the destructive actions", () => {
    expect(destructive.length).toBeGreaterThan(0);
  });

  it.each(destructive.map(({ tool, spec }) => [`${tool.name}.${spec.name}`, tool, spec] as const))(
    "%s accepts dryRun",
    (_name, _tool, spec) => {
      const shape = (spec.input as unknown as { shape: Record<string, unknown> }).shape;
      expect(Object.keys(shape)).toContain("dryRun");
    }
  );
});
