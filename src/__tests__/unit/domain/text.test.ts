import { describe, expect, it } from "vitest";
import { countOf, plural } from "../../../domain/text";

describe("count-aware prose", () => {
  it("agrees the noun with the count, including zero", () => {
    expect(countOf(1, "item")).toBe("1 item");
    expect(countOf(3, "item")).toBe("3 items");
    expect(countOf(0, "item")).toBe("0 items");
  });

  it("supports irregular plurals and verb forms", () => {
    expect(countOf(2, "entry", "entries")).toBe("2 entries");
    expect(plural(1, "is", "are")).toBe("is");
    expect(plural(2, "is", "are")).toBe("are");
  });
});
