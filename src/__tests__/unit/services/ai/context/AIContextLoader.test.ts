import { describe, expect, it } from "vitest";
import { AIContextLoader } from "../../../../../services/ai/context/AIContextLoader";
import { withAIMeta } from "../../../../../services/ai/context/response-meta";
import { fakePMS, label, makeIssue } from "./harness";

describe("AIContextLoader", () => {
  it("renders the real sprint, backlog and label catalog and reports what grounded the prompt", async () => {
    const fake = fakePMS({
      issues: [
        makeIssue(12, { title: "Login fails on Safari", labels: ["bug"] }),
        makeIssue(13, { title: "Add dark mode", labels: ["feature"] }),
      ],
    });
    fake.sprints.getCurrentSprint.mockResolvedValue({
      title: "Sprint 7",
      startDate: "2026-12-01T00:00:00Z",
      endDate: "2026-12-14T00:00:00Z",
      issueDetails: [makeIssue(12, { title: "Login fails on Safari", labels: ["bug"] })],
    });
    fake.labels.listLabels.mockResolvedValue([label("bug", "Something broken"), label("feature")]);

    const { value: ctx, meta } = await withAIMeta(() =>
      new AIContextLoader(fake.pms).load({ sprint: {}, backlog: {}, labels: true })
    );

    expect(ctx.text).toContain('Current sprint "Sprint 7"');
    expect(ctx.text).toContain("#12 [active] Login fails on Safari");
    expect(ctx.text).toContain("#13");
    expect(ctx.text).toContain("bug — Something broken");
    expect(ctx.labelCatalog).toEqual(["bug", "feature"]);
    expect([...ctx.issueNumbers].sort()).toEqual([12, 13]);
    expect(meta.groundedOn.map((s) => s.source).sort()).toEqual(["backlog", "labels", "sprint"]);
    expect(meta.groundedOn.find((s) => s.source === "sprint")).toMatchObject({
      ref: "Sprint 7",
      items: 1,
    });
  });

  it("never exceeds its token budget and says the list is partial", async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      makeIssue(i + 1, {
        title: `Backlog item number ${i + 1} with a reasonably long descriptive title`,
      })
    );
    const fake = fakePMS({ issues: many });

    const { value: ctx, meta } = await withAIMeta(() =>
      new AIContextLoader(fake.pms).load({ backlog: { limit: 300 }, budgetTokens: 400 })
    );

    expect(ctx.tokens).toBeLessThanOrEqual(420);
    expect(ctx.text).toMatch(/\d+ more not shown/);
    const backlog = meta.groundedOn.find((s) => s.source === "backlog");
    expect(backlog?.truncated).toBe(true);
    expect(backlog?.items).toBeLessThan(300);
    // The numbers the model may reference are only those that were actually shown.
    expect(ctx.issueNumbers.size).toBe(backlog?.items);
  });

  it("reports an unreadable source as a gap and still grounds on the rest", async () => {
    const fake = fakePMS({ issues: [makeIssue(1)] });
    fake.sprints.getCurrentSprint.mockResolvedValue(null);

    const { value: ctx, meta } = await withAIMeta(() =>
      new AIContextLoader(fake.pms).load({ sprint: {}, backlog: {} })
    );

    expect(ctx.gaps).toEqual([{ source: "sprint", reason: "no active sprint" }]);
    expect(ctx.text).toContain("#1");
    expect(meta.groundingGaps).toEqual([{ source: "sprint", reason: "no active sprint" }]);
    expect(meta.groundedOn.map((s) => s.source)).toEqual(["backlog"]);
  });

  it("flags a backlog read that GitHub itself capped", async () => {
    const fake = fakePMS({ issues: [makeIssue(1)] });
    fake.issues.listIssuesPage.mockResolvedValue({
      issues: [makeIssue(1)],
      totalCount: 5000,
      truncated: true,
    });

    const { value: ctx } = await withAIMeta(() =>
      new AIContextLoader(fake.pms).load({ backlog: {} })
    );

    expect(ctx.text).toContain("1 of 5000 open issues");
    expect(ctx.sources[0].truncated).toBe(true);
  });

  it("uses already-loaded issues without a second GitHub read", async () => {
    const fake = fakePMS();
    const loaded = makeIssue(42, { title: "Known", description: "Detailed body" });

    const { value: ctx } = await withAIMeta(() =>
      new AIContextLoader(fake.pms).load({ issues: { loaded: [loaded] } })
    );

    expect(fake.issues.getIssue).not.toHaveBeenCalled();
    expect(ctx.text).toContain("Detailed body");
  });
});
