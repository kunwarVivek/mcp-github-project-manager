import { describe, expect, it } from "vitest";
import { declaredBlockerNumbers, hasOpenBlocker } from "../../../services/agent/TaskBlockers";

describe("declaredBlockerNumbers", () => {
  it.each([
    ["Blocked by #12", [12]],
    ["blocked by 12, #13 and 14", [12, 13, 14]],
    ["Blocker: #7", [7]],
    ["Depends on #3 & #4", [3, 4]],
    ["Depends: 9", [9]],
    ["Depends on #1\n\nBlocked by #2", [1, 2]],
  ])("reads the blockers of %j", (body, expected) => {
    expect(declaredBlockerNumbers(body).sort((a, b) => a - b)).toEqual(expected);
  });

  it.each([
    ["a body that names none", "Implement the parser, see #5 for background."],
    ["a feature id list, not issue numbers", "**Depends on:** F1, F2"],
    ["an empty body", ""],
  ])("finds none in %s", (_, body) => {
    expect(declaredBlockerNumbers(body)).toEqual([]);
  });
});

describe("hasOpenBlocker", () => {
  it("is blocked by a declared blocker that is still open, not by one that is closed", () => {
    const blocked = { body: "Depends on #12", labels: [] };

    expect(hasOpenBlocker(blocked, new Set([12]))).toBe(true);
    expect(hasOpenBlocker(blocked, new Set([30]))).toBe(false);
  });

  it("is blocked by the blocked label, whatever its case", () => {
    expect(hasOpenBlocker({ body: "", labels: ["Blocked"] }, new Set())).toBe(true);
  });

  it("is blocked by a native edge to an open issue, not by one to a closed issue", () => {
    const edge = (state: string) => ({
      body: "",
      labels: [],
      blockedBy: { nodes: [{ number: 5, state }] },
    });

    expect(hasOpenBlocker(edge("OPEN"), new Set())).toBe(true);
    expect(hasOpenBlocker(edge("CLOSED"), new Set())).toBe(false);
  });
});
