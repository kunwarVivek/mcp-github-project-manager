import { describe, expect, it } from "vitest";
import { ResourceStatus } from "../../../../../domain/resource-types";
import {
  issueToBacklogItem,
  issueToIssueInput,
  loadBacklogItems,
  loadIssueInputs,
} from "../../../../../services/ai/context/backlog-items";
import { withAIMeta } from "../../../../../services/ai/context/response-meta";
import { fakePMS, makeIssue } from "./harness";

describe("real issues as sprint-planning input", () => {
  it("reads points, priority and blockers from the issue instead of inventing them", () => {
    const item = issueToBacklogItem(
      makeIssue(12, { labels: ["bug", "points:5", "priority:High"], blockedBy: [3, 4] })
    );

    expect(item).toMatchObject({
      id: "12",
      points: 5,
      priority: "high",
      dependencies: ["3", "4"],
    });
  });

  it("leaves points and priority absent when the issue carries neither", () => {
    const item = issueToBacklogItem(makeIssue(1, { labels: ["bug"] }));

    expect(item.points).toBeUndefined();
    expect(item.priority).toBeUndefined();
    expect(item.dependencies).toBeUndefined();
  });

  it("loads the open backlog and says when it is only a window onto a larger one", async () => {
    const fake = fakePMS();
    fake.issues.listIssuesPage.mockResolvedValue({
      issues: [makeIssue(1), makeIssue(2)],
      totalCount: 40,
      truncated: true,
    });

    const { value, meta } = await withAIMeta(() => loadBacklogItems(fake.pms, 2));

    expect(fake.issues.listIssuesPage).toHaveBeenCalledWith({ status: "open", limit: 2 });
    expect(value).toMatchObject({ total: 40, truncated: true });
    expect(value.items.map((i) => i.id)).toEqual(["1", "2"]);
    expect(meta.groundedOn).toEqual([{ source: "backlog", items: 2, truncated: true }]);
  });

  it("maps closed issues to closed duplicate-detection inputs", async () => {
    const fake = fakePMS({
      issues: [makeIssue(1), makeIssue(2, { status: ResourceStatus.CLOSED })],
    });

    const { issues } = await loadIssueInputs(fake.pms);

    expect(issues.map((i) => [i.number, i.state])).toEqual([
      [1, "open"],
      [2, "closed"],
    ]);
    expect(issueToIssueInput(makeIssue(9)).body).toBe("Body of issue 9");
  });

  it("keeps the idempotency marker a create appended out of what a model or an embedding reads", () => {
    const marker =
      "<!-- mcp-idempotency:v1 key=8819c2bc1881d4db3f258c429980ec21 fp=87305c3c9820206c -->";
    const issue = makeIssue(9, { description: `Retry fails.\n\n${marker}` });

    expect(issueToIssueInput(issue).body).toBe("Retry fails.");
    expect(issueToBacklogItem(issue).description).toBe("Retry fails.");
  });
});
