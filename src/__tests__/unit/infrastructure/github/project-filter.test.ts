import { describe, expect, it } from "vitest";
import { anyLabelFilter } from "../../../../infrastructure/github/project-filter";

describe("anyLabelFilter", () => {
  it("selects the items with any of the labels: each name in quotes, separated by commas", () => {
    expect(anyLabelFilter(["bug"])).toBe('label:"bug"');
    expect(anyLabelFilter(["bug", "help wanted"])).toBe('label:"bug","help wanted"');
  });

  it.each([
    "priority:high",
    "phase:2",
    "seed:20261217-174110",
    "area/api",
    "v1.2.3",
    "Needs Review",
    "seed-ai-plan",
    "complexity-3",
    "good_first_issue",
  ])("takes the label %s as it is", (name) => {
    expect(anyLabelFilter([name])).toBe(`label:"${name}"`);
  });

  it("has nothing to send when there are no labels", () => {
    expect(anyLabelFilter(undefined)).toBeUndefined();
    expect(anyLabelFilter([])).toBeUndefined();
  });

  it.each([
    ['say "hi"'],
    ["it's"],
    ["back\\slash"],
    ["a,b"],
    ["ta*"],
    ["-bug"],
    ["@me"],
    ["x#1"],
    ["büg"],
    ["bug "],
    [" bug"],
    ["a  b"],
    ["a..b"],
    [""],
  ])(
    "sends no filter for the label %j: GitHub has no verified way to read it literally",
    (name) => {
      expect(anyLabelFilter([name])).toBeUndefined();
    }
  );

  it("sends no filter when only one of the labels cannot be taken: leaving it out would select fewer items than asked for", () => {
    expect(anyLabelFilter(["bug", 'say "hi"'])).toBeUndefined();
  });
});
