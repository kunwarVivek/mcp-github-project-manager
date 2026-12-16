import { describe, expect, it, vi } from "vitest";
import type { ProjectManagementService } from "../../../services/ProjectManagementService";
import { TaskMaterializationService } from "../../../services/TaskMaterializationService";
import { partialFake } from "../../helpers/aiFakes";

/** In-memory GitHub boundary: issues, milestones and sprints persist across runs. */
function fakeGitHub() {
  const issues: Array<{
    id: string;
    number: number;
    title: string;
    description: string;
    labels: string[];
  }> = [];
  const milestones: Array<{ id: string; number: number; title: string }> = [];
  const sprints: Array<{ id: string; title: string }> = [];
  const createIssue = vi.fn(
    async (d: { title: string; description: string; labels?: string[] }) => {
      const issue = {
        id: `I_${issues.length + 1}`,
        number: issues.length + 1,
        ...d,
        labels: d.labels ?? [],
      };
      issues.push(issue);
      return issue;
    }
  );
  const createMilestone = vi.fn(async (d: { title: string }) => {
    const m = { id: `M_${milestones.length + 1}`, number: milestones.length + 1, title: d.title };
    milestones.push(m);
    return m;
  });
  // Like the real sprint repository: sprints belong to a project, none is guessed.
  const listSprints = vi.fn(async (_status: string, projectId?: string) => {
    if (!projectId) throw new Error("projectId is required");
    return sprints;
  });
  const addIssuesToSprint = vi.fn(async (d: { projectId?: string }) => {
    if (!d.projectId) throw new Error("projectId is required");
    return {};
  });
  const createSprint = vi.fn(async (d: { title: string }) => {
    const s = { id: `S_${sprints.length + 1}`, title: d.title };
    sprints.push(s);
    return s;
  });
  // Project membership, keyed by issue node id.
  const projectItems = new Map<string, string[]>();
  const addProjectItem = vi.fn(async (d: { projectId: string; contentId: string }) => {
    projectItems.set(d.contentId, [...(projectItems.get(d.contentId) ?? []), d.projectId]);
    return {};
  });
  const getIssueProjectMembership = vi.fn(async (issueId: string) => ({
    projectIds: projectItems.get(issueId) ?? [],
  }));
  // Like GitHub: newest-first or oldest-first connection pages, `limit` per page.
  const listIssuesPaged = vi.fn(
    async (o: { labels?: string[]; limit: number; cursor?: string; direction?: string }) => {
      const matching = issues.filter((i) => (o.labels ?? []).every((l) => i.labels.includes(l)));
      const ordered = o.direction === "asc" ? matching : [...matching].reverse();
      const start = o.cursor ? Number(o.cursor) : 0;
      const items = ordered.slice(start, start + o.limit);
      const end = start + items.length;
      const hasMore = end < ordered.length;
      return {
        items,
        pageInfo: { hasMore, ...(hasMore ? { nextCursor: String(end) } : {}) },
        truncated: false,
        view: "summary",
      };
    }
  );
  // Native blocked-by edges, keyed by the blocked issue's node id.
  const edges = new Map<string, number[]>();
  const addIssueBlocker = vi.fn(async (issueId: string, blockingId: string) => {
    const blocker = issues.find((i) => i.id === blockingId);
    edges.set(issueId, [...(edges.get(issueId) ?? []), blocker?.number ?? 0]);
    return {};
  });
  const listIssueBlockers = vi.fn(async (issueId: string) =>
    (edges.get(issueId) ?? []).map((n) => ({ blockingIssueNumber: n }))
  );
  const subIssueLinks: Array<{ parent: number; child: number }> = [];
  const addSubIssue = vi.fn(async (parent: number, child: number) => {
    subIssueLinks.push({ parent, child });
    return {};
  });
  const getParentIssue = vi.fn(async (child: number) => {
    const link = subIssueLinks.find((l) => l.child === child);
    return link ? { number: link.parent } : null;
  });
  const labelNames: string[] = ["ai-generated"];
  const createLabel = vi.fn(async (d: { name: string }) => {
    labelNames.push(d.name);
    return { id: labelNames.length, name: d.name, color: "ededed", description: "" };
  });
  const pms = partialFake<ProjectManagementService>({
    issues: {
      listIssuesPaged,
      getIssueProjectMembership,
      createIssue,
      addIssueBlocker,
      listIssueBlockers,
    } as never,
    labels: {
      listLabels: async () => labelNames.map((name, id) => ({ id, name })),
      createLabel,
    } as never,
    milestones: { listMilestones: async () => milestones, createMilestone } as never,
    sprints: {
      listSprints,
      createSprint,
      addIssuesToSprint,
    } as never,
    linking: { addProjectItem } as never,
    subIssues: { addSubIssue, getParentIssue } as never,
  });
  return {
    pms,
    addIssueBlocker,
    createLabel,
    labelNames,
    createIssue,
    createMilestone,
    createSprint,
    listSprints,
    addIssuesToSprint,
    addProjectItem,
    addSubIssue,
    subIssueLinks,
    issues,
    listIssuesPaged,
  };
}

const tasks = [
  { id: "a", title: "Set up schema", description: "Create the tables" },
  {
    id: "b",
    title: "Build API",
    description: "Expose the endpoints",
    dependencies: [{ id: "a", type: "blocks" }],
  },
];

describe("TaskMaterializationService", () => {
  it("rejects a missing projectId instead of reporting a zero-created success", async () => {
    const gh = fakeGitHub();
    await expect(new TaskMaterializationService(gh.pms).materialize({ tasks })).rejects.toThrow(
      /projectId is required/
    );
    expect(gh.createIssue).not.toHaveBeenCalled();
  });

  it("dryRun returns the plan and writes nothing", async () => {
    const gh = fakeGitHub();
    const result = await new TaskMaterializationService(gh.pms).materialize({
      tasks,
      projectId: "P1",
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.plan.map((p) => [p.title, p.action])).toEqual([
      ["Set up schema", "create"],
      ["Build API", "create"],
    ]);
    expect(result.plan[0].phase).toBeLessThan(result.plan[1].phase);
    expect(gh.createIssue).not.toHaveBeenCalled();
    expect(gh.createMilestone).not.toHaveBeenCalled();
    expect(gh.createSprint).not.toHaveBeenCalled();
  });

  it("applies sprints of the given project, with no error", async () => {
    const gh = fakeGitHub();
    const svc = new TaskMaterializationService(gh.pms);

    const dry = await svc.materialize({ tasks, projectId: "P1", dryRun: true });
    expect(dry.plan).toHaveLength(2);
    expect(gh.createSprint).not.toHaveBeenCalled();

    const applied = await svc.materialize({ tasks, projectId: "P1" });
    expect(applied.errors ?? []).toEqual([]);
    expect(gh.listSprints).toHaveBeenCalledWith("all", "P1");
    expect(applied.sprints.length).toBeGreaterThan(0);
    expect(gh.addIssuesToSprint).toHaveBeenCalledWith(expect.objectContaining({ projectId: "P1" }));
  });

  it("re-running the same input creates nothing new", async () => {
    const gh = fakeGitHub();
    const svc = new TaskMaterializationService(gh.pms);

    const first = await svc.materialize({ tasks, projectId: "P1" });
    expect(first.issues).toHaveLength(2);
    expect(gh.addProjectItem).toHaveBeenCalledTimes(2);

    const second = await svc.materialize({ tasks, projectId: "P1" });

    expect(second.issues).toHaveLength(0);
    expect(second.skipped.map((s) => s.title).sort()).toEqual(["Build API", "Set up schema"]);
    expect(gh.issues).toHaveLength(2);
    expect(gh.createMilestone).toHaveBeenCalledTimes(first.milestones.length);
    expect(gh.createSprint).toHaveBeenCalledTimes(first.sprints.length);

    const dry = await svc.materialize({ tasks, projectId: "P1", dryRun: true });
    expect(dry.plan.every((p) => p.action === "exists")).toBe(true);
  });

  it("a different project gets its own issues", async () => {
    const gh = fakeGitHub();
    const svc = new TaskMaterializationService(gh.pms);
    await svc.materialize({ tasks, projectId: "P1" });
    const other = await svc.materialize({ tasks, projectId: "P2" });
    expect(other.issues).toHaveLength(2);
  });

  it("records task dependencies as native blocked-by edges, once", async () => {
    const gh = fakeGitHub();
    const svc = new TaskMaterializationService(gh.pms);

    const first = await svc.materialize({ tasks, projectId: "P1" });
    expect(first.dependencies.created).toEqual([
      { task: "Build API", blockedBy: "Set up schema", issueNumber: 2, blockedByIssueNumber: 1 },
    ]);
    expect(gh.addIssueBlocker).toHaveBeenCalledWith("I_2", "I_1");

    const second = await svc.materialize({ tasks, projectId: "P1" });
    expect(second.dependencies.created).toHaveLength(0);
    expect(second.dependencies.skipped.map((e) => e.reason)).toEqual(["edge already exists"]);
    expect(gh.addIssueBlocker).toHaveBeenCalledTimes(1);
  });

  it("reports a dependency on a task that is not in the plan instead of dropping it", async () => {
    const gh = fakeGitHub();
    const result = await new TaskMaterializationService(gh.pms).materialize({
      projectId: "P1",
      tasks: [{ id: "b", title: "Build API", description: "x", dependencies: [{ id: "ghost" }] }],
    });
    expect(result.dependencies.failed).toEqual([
      expect.objectContaining({ task: "Build API", blockedBy: "ghost" }),
    ]);
    expect(gh.addIssueBlocker).not.toHaveBeenCalled();
  });

  it("creates the labels it applies when they do not exist yet", async () => {
    const gh = fakeGitHub();
    const result = await new TaskMaterializationService(gh.pms).materialize({
      projectId: "P1",
      tasks: [{ id: "a", title: "T", description: "d", priority: "high", tags: ["backend"] }],
    });
    expect(result.labels.existing).toEqual(["ai-generated"]);
    expect(result.labels.created.sort()).toEqual(["backend", "phase:1", "priority:high"]);
    expect(gh.labelNames).toEqual(expect.arrayContaining(["backend", "phase:1", "priority:high"]));
    // Created before the issue that applies them.
    expect(gh.createLabel.mock.invocationCallOrder[0]).toBeLessThan(
      gh.createIssue.mock.invocationCallOrder[0]
    );
  });

  describe("PRD linkage", () => {
    const common = [{ id: "t", title: "Set up CI", description: "Pipeline" }];

    it("two PRDs sharing a task title get two issues, each naming its own PRD", async () => {
      const gh = fakeGitHub();
      const service = new TaskMaterializationService(gh.pms);

      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      await service.materialize({ tasks: common, projectId: "P1", prd: "20" });

      expect(gh.createIssue).toHaveBeenCalledTimes(2);
      expect(gh.issues[0]?.description).toContain("Part of PRD #10");
      expect(gh.issues[1]?.description).toContain("Part of PRD #20");
    });

    it("re-running the same PRD's plan reuses its issues", async () => {
      const gh = fakeGitHub();
      const service = new TaskMaterializationService(gh.pms);

      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      const again = await service.materialize({ tasks: common, projectId: "P1", prd: "10" });

      expect(gh.createIssue).toHaveBeenCalledTimes(1);
      expect(again.skipped).toHaveLength(1);
    });

    it("makes every created issue a sub-issue of its PRD, so the PRD lists its tasks", async () => {
      const gh = fakeGitHub();

      await new TaskMaterializationService(gh.pms).materialize({
        tasks,
        projectId: "P1",
        prd: "10",
      });

      expect(gh.subIssueLinks).toEqual([
        { parent: 10, child: 1 },
        { parent: 10, child: 2 },
      ]);
    });

    it("reports an issue that could not be linked to its PRD instead of staying silent", async () => {
      const gh = fakeGitHub();
      gh.addSubIssue.mockRejectedValue(new Error("sub-issues disabled"));

      const result = await new TaskMaterializationService(gh.pms).materialize({
        tasks: common,
        projectId: "P1",
        prd: "10",
      });

      expect(result.issues).toHaveLength(1);
      expect(result.errors?.[0]?.error).toContain("sub-issue of PRD #10");
    });

    it("without a PRD nothing is linked and the issue body carries no PRD line", async () => {
      const gh = fakeGitHub();

      await new TaskMaterializationService(gh.pms).materialize({ tasks: common, projectId: "P1" });

      expect(gh.addSubIssue).not.toHaveBeenCalled();
      expect(gh.issues[0]?.description).not.toContain("Part of PRD");
    });
  });

  describe("idempotency lookup", () => {
    it("finds earlier tasks past the old 1000-issue cap by paging, so a re-run creates nothing", async () => {
      const gh = fakeGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      await svc.materialize({ tasks, projectId: "P1" });
      const created = gh.issues.length;
      // 1,200 newer issues carrying the same label push the earlier tasks past any single capped list.
      for (let n = 0; n < 1200; n++) {
        gh.issues.push({
          id: `X_${n}`,
          number: 1000 + n,
          title: `noise ${n}`,
          description: "no marker",
          labels: ["ai-generated"],
        });
      }

      const again = await svc.materialize({ tasks, projectId: "P1" });

      expect(again.issues).toHaveLength(0);
      expect(again.skipped).toHaveLength(2);
      expect(gh.issues).toHaveLength(created + 1200);
      // 1,202 labelled issues need 13 pages of 100: it paged instead of taking one capped list.
      expect(gh.listIssuesPaged.mock.calls.length).toBeGreaterThan(12);
      expect(gh.listIssuesPaged.mock.calls.every(([o]) => o.labels?.includes("ai-generated"))).toBe(
        true
      );
    });
  });

  describe("re-running a half-created plan", () => {
    it("adds an issue whose project-add failed to the project and reports it repaired, not skipped", async () => {
      const gh = fakeGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      gh.addProjectItem.mockRejectedValue(new Error("GitHub 502"));
      const first = await svc.materialize({ tasks, projectId: "P1" });
      expect(first.issues).toHaveLength(2);
      expect(first.errors?.map((e) => e.error).join(" ")).toContain("project-add failed");

      gh.addProjectItem.mockReset();
      gh.addProjectItem.mockImplementation(async () => ({}) as never);
      const second = await svc.materialize({ tasks, projectId: "P1" });

      expect(second.issues).toHaveLength(0);
      expect(second.skipped).toHaveLength(0);
      expect(second.repaired.map((r) => [r.title, r.repairs])).toEqual([
        ["Set up schema", ["project item"]],
        ["Build API", ["project item"]],
      ]);
      expect(gh.addProjectItem).toHaveBeenCalledTimes(2);
      expect(gh.issues).toHaveLength(2);
    });

    it("links an issue whose PRD link failed, and a third run finds nothing left to do", async () => {
      const gh = fakeGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      const one = [{ id: "t", title: "Set up CI", description: "Pipeline" }];
      gh.addSubIssue.mockRejectedValueOnce(new Error("sub-issues disabled"));
      await svc.materialize({ tasks: one, projectId: "P1", prd: "10" });
      expect(gh.subIssueLinks).toEqual([]);

      const second = await svc.materialize({ tasks: one, projectId: "P1", prd: "10" });
      expect(second.repaired).toEqual([
        { title: "Set up CI", issueNumber: 1, repairs: ["PRD sub-issue link"] },
      ]);
      expect(gh.subIssueLinks).toEqual([{ parent: 10, child: 1 }]);

      const third = await svc.materialize({ tasks: one, projectId: "P1", prd: "10" });
      expect(third.repaired).toEqual([]);
      expect(third.skipped).toHaveLength(1);
    });
  });
});
