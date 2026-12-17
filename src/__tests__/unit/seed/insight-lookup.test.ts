import { describe, expect, it } from "vitest";
import {
  callsAboutLead,
  insightAbout,
  insightCovering,
} from "../../../../scripts/seed/journeys/support";
import type { Json } from "../../../../scripts/seed/runtime/client";

/** A digest row for `type`; a similar-insights group row when `members` is given (lead first). */
function row(type: string, ref: string, extra: Json = {}, members?: string[]): Json {
  return {
    type,
    subject: { kind: "issue", ref },
    relatedSubjects: [],
    ...(members ? { group: { count: members.length, refs: members } } : {}),
    ...extra,
  };
}

describe("insightAbout", () => {
  const members = Array.from({ length: 9 }, (_, i) => `#${1786 + i}`);
  const group = row("stalled_item", "#1786", {}, members);

  it("finds a fixture that is the weakest of nine grouped look-alikes, not only the top three", () => {
    expect(insightAbout([group], "stalled_item", "#1794")).toBe(group);
    expect(insightAbout([group], "stalled_item", "#1786")).toBe(group);
  });

  it("does not find a ref the group does not list, or the same ref under another type", () => {
    expect(insightAbout([group], "stalled_item", "#1900")).toBeUndefined();
    expect(insightAbout([group], "cycle_time_outlier", "#1794")).toBeUndefined();
  });

  it("finds a subject folded into an insight by cause", () => {
    const rooted = row("blocked_chain", "#10", {
      relatedSubjects: [{ kind: "issue", ref: "#11" }],
    });
    expect(insightAbout([rooted], "blocked_chain", "#11")).toBe(rooted);
  });
});

describe("insightCovering", () => {
  it("finds a fleet verdict by the agent it covers, and a grouped row by a member", () => {
    const fleet = row("agent_stale", "PVT_1", { agentIds: ["agent-a", "agent-b"] });
    expect(insightCovering([fleet], "agent_stale", "agent-b")).toBe(fleet);
    expect(insightCovering([fleet], "agent_stale", "agent-c")).toBeUndefined();
    const group = row("pr_stale", "#1718", {}, ["#1718", "#1811"]);
    expect(insightCovering([group], "pr_stale", "#1811")).toBe(group);
  });
});

describe("callsAboutLead", () => {
  const issueCall = { tool: "manage_issues", args: { action: "get", issueId: "1792" } };
  const prCall = { tool: "manage_prs", args: { action: "get", pullNumber: 1811 } };

  it("restates the args that name the subject for the lead of its group, keeping their type", () => {
    expect(callsAboutLead([issueCall], "#1792", "#1786")).toEqual([
      { tool: "manage_issues", args: { action: "get", issueId: "1786" } },
    ]);
    expect(callsAboutLead([prCall], "#1811", "#1718")).toEqual([
      { tool: "manage_prs", args: { action: "get", pullNumber: 1718 } },
    ]);
  });

  it("leaves the calls alone when the subject leads, and the args that do not name it", () => {
    expect(callsAboutLead([issueCall], "#1792", "#1792")).toEqual([issueCall]);
    const other = {
      tool: "analytics",
      args: { action: "throughput", projectId: "PVT_1", days: 7 },
    };
    expect(callsAboutLead([other], "#1792", "#1786")).toEqual([other]);
  });
});
