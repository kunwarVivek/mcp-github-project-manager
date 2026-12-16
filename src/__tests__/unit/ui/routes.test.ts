import { describe, expect, it } from "vitest";
import { attentionQuery } from "../../../../ui/src/lib/endpoints";
import { visibleViews } from "../../../../ui/src/lib/roles";
import { correctedHash, hrefFor, parseRoute, resolveRoute } from "../../../../ui/src/lib/routes";

describe("dashboard routes", () => {
  it("gives every role and the platform view its own kind", () => {
    for (const kind of ["exec", "pm", "em", "orchestrator", "reviewer", "ops"] as const) {
      expect(parseRoute(`#/${kind}`)).toEqual({ kind });
    }
  });

  it("parses detail routes and round-trips ids that need escaping", () => {
    expect(parseRoute("#/tasks/42")).toEqual({ kind: "task", number: 42 });
    expect(parseRoute("#/milestones/7")).toEqual({ kind: "milestone", number: 7 });
    const insight = { kind: "insight", id: "budget_exhausted:agent/a#1" } as const;
    expect(parseRoute(hrefFor(insight))).toEqual(insight);
    const agent = { kind: "agent", id: "agent 1" } as const;
    expect(hrefFor(agent)).toBe("#/agents/agent%201");
    expect(parseRoute(hrefFor(agent))).toEqual(agent);
  });

  it("rejects ids that name nothing instead of guessing", () => {
    expect(parseRoute("#/tasks/abc")).toBeUndefined();
    expect(parseRoute("#/tasks/0")).toBeUndefined();
    expect(parseRoute("#/tasks")).toBeUndefined();
    expect(parseRoute("#/agents/%E0%A4%A")).toBeUndefined();
  });

  it("shows detail routes even when no role is offered, and corrects a bad detail hash", () => {
    const views = visibleViews(["exec"]);
    expect(resolveRoute("#/tasks/9", views)).toEqual({ kind: "task", number: 9 });
    expect(correctedHash("#/tasks/9", views)).toBeUndefined();
    expect(correctedHash("#/tasks/x", views)).toBe("#/exec");
  });
});

describe("attention query", () => {
  it("sends only what is set", () => {
    expect(attentionQuery({ role: "pm" })).toBe("role=pm");
    expect(
      attentionQuery({
        role: "em",
        limit: 20,
        cursor: "abc",
        minSeverity: "high",
        types: ["agent_stale", "budget_exhausted"],
        agentId: "a-1",
      })
    ).toBe(
      "role=em&limit=20&cursor=abc&minSeverity=high&types=agent_stale%2Cbudget_exhausted&agentId=a-1"
    );
    expect(attentionQuery({ role: "pm", types: [], cursor: "" })).toBe("role=pm");
  });
});
