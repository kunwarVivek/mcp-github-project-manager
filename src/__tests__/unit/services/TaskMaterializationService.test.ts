import { describe, expect, it } from "vitest";
import { TaskMaterializationService } from "../../../services/TaskMaterializationService";
import { materializationGitHub } from "../../helpers/MaterializationGitHub";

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
    const gh = materializationGitHub();
    await expect(new TaskMaterializationService(gh.pms).materialize({ tasks })).rejects.toThrow(
      /projectId is required/
    );
    expect(gh.createIssue).not.toHaveBeenCalled();
  });

  it("dryRun returns the plan and writes nothing", async () => {
    const gh = materializationGitHub();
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
    const gh = materializationGitHub();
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
    const gh = materializationGitHub();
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
    const gh = materializationGitHub();
    const svc = new TaskMaterializationService(gh.pms);
    await svc.materialize({ tasks, projectId: "P1" });
    const other = await svc.materialize({ tasks, projectId: "P2" });
    expect(other.issues).toHaveLength(2);
  });

  it("records task dependencies as native blocked-by edges, once", async () => {
    const gh = materializationGitHub();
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
    const gh = materializationGitHub();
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
    const gh = materializationGitHub();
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
      const gh = materializationGitHub();
      const service = new TaskMaterializationService(gh.pms);

      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      await service.materialize({ tasks: common, projectId: "P1", prd: "20" });

      expect(gh.createIssue).toHaveBeenCalledTimes(2);
      expect(gh.issues[0]?.description).toContain("Part of PRD #10");
      expect(gh.issues[1]?.description).toContain("Part of PRD #20");
    });

    it("re-running the same PRD's plan reuses its issues", async () => {
      const gh = materializationGitHub();
      const service = new TaskMaterializationService(gh.pms);

      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      const again = await service.materialize({ tasks: common, projectId: "P1", prd: "10" });

      expect(gh.createIssue).toHaveBeenCalledTimes(1);
      expect(again.skipped).toHaveLength(1);
    });

    it("makes every created issue a sub-issue of its PRD, so the PRD lists its tasks", async () => {
      const gh = materializationGitHub();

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
      const gh = materializationGitHub();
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
      const gh = materializationGitHub();

      await new TaskMaterializationService(gh.pms).materialize({ tasks: common, projectId: "P1" });

      expect(gh.addSubIssue).not.toHaveBeenCalled();
      expect(gh.issues[0]?.description).not.toContain("Part of PRD");
    });
  });

  describe("idempotency lookup", () => {
    it("finds earlier tasks past the old 1000-issue cap by paging, so a re-run creates nothing", async () => {
      const gh = materializationGitHub();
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
      const gh = materializationGitHub();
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
      const gh = materializationGitHub();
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
