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

  describe("re-running after GitHub failed part of the plan", () => {
    /** GitHub's answer when a GraphQL mutation fails on its side: the write may or may not have landed. */
    const GITHUB_INTERNAL =
      "Request failed due to following response errors:\n - Something went wrong while executing your query on 2026-12-17T15:45:12Z. Please include `2363:1CBFCA:2046DA6:31877A8:6B240387` when reporting this issue.";
    /** Three phases: Build API needs the schema, Build UI needs both. */
    const chain = [
      { id: "a", title: "Set up schema", description: "Create the tables" },
      {
        id: "b",
        title: "Build API",
        description: "Expose the endpoints",
        dependencies: [{ id: "a", type: "blocks" }],
      },
      {
        id: "c",
        title: "Build UI",
        description: "Call the API",
        dependencies: [
          { id: "a", type: "blocks" },
          { id: "b", type: "blocks" },
        ],
      },
    ];
    const input = { tasks: chain, projectId: "P1", prd: "10" };
    const edgeOf = (e: { task: string; blockedBy: string }) => [e.task, e.blockedBy];

    it("writes only the task GitHub failed, keeps the others and writes nothing twice", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      gh.createIssue.mockRejectedValueOnce(new Error(GITHUB_INTERNAL));

      const first = await svc.materialize(input);

      expect(first.issues.map((i) => i.title)).toEqual(["Build API", "Build UI"]);
      expect(first.errors).toEqual([{ title: "Set up schema", error: GITHUB_INTERNAL }]);
      // The edge between the two issues that exist is written; the ones that need the missing task are not.
      expect(first.dependencies.created.map(edgeOf)).toEqual([["Build UI", "Build API"]]);
      expect(first.dependencies.failed.map((e) => [...edgeOf(e), e.error])).toEqual([
        ["Build API", "Set up schema", "the blocking task's issue was not created"],
        ["Build UI", "Set up schema", "the blocking task's issue was not created"],
      ]);

      // The preview of the re-run names exactly the task that is missing.
      const preview = await svc.materialize({ ...input, dryRun: true });
      expect(preview.plan.map((p) => [p.title, p.action])).toEqual([
        ["Set up schema", "create"],
        ["Build API", "exists"],
        ["Build UI", "exists"],
      ]);

      const second = await svc.materialize(input);

      expect(second.errors).toBeUndefined();
      expect(second.issues.map((i) => i.title)).toEqual(["Set up schema"]);
      expect(second.skipped.map((s) => s.title)).toEqual(["Build API", "Build UI"]);
      expect(second.dependencies.created.map(edgeOf)).toEqual([
        ["Build API", "Set up schema"],
        ["Build UI", "Set up schema"],
      ]);
      expect(second.dependencies.skipped.map((e) => [...edgeOf(e), e.reason])).toEqual([
        ["Build UI", "Build API", "edge already exists"],
      ]);
      expect(second.dependencies.failed).toEqual([]);

      // Across both calls GitHub holds each thing once.
      expect(gh.issues.map((i) => i.title).sort()).toEqual([
        "Build API",
        "Build UI",
        "Set up schema",
      ]);
      expect(gh.blockedBy().sort()).toEqual([
        ["Build API", "Set up schema"],
        ["Build UI", "Build API"],
        ["Build UI", "Set up schema"],
      ]);
      expect(gh.addIssueBlocker).toHaveBeenCalledTimes(3);
      expect(gh.createMilestone).toHaveBeenCalledTimes(3);
      expect(gh.createSprint).toHaveBeenCalledTimes(3);
      expect(new Set(gh.labelNames).size).toBe(gh.labelNames.length);
      expect(gh.addProjectItem).toHaveBeenCalledTimes(3);
      expect(gh.subIssueLinks.map((l) => [l.parent, l.child]).sort()).toEqual([
        [10, 1],
        [10, 2],
        [10, 3],
      ]);
      expect(gh.addIssuesToSprint.mock.calls.flatMap(([d]) => d.issueIds).sort()).toEqual([
        "I_1",
        "I_2",
        "I_3",
      ]);
    });

    it("finds an issue GitHub created before it answered with an error and completes it, instead of writing a second", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      gh.createIssue.mockImplementationOnce(async (d) => {
        await gh.writeIssue(d);
        throw new Error(GITHUB_INTERNAL);
      });

      const first = await svc.materialize(input);

      // The write landed, but the answer was an error: the call can only report the task as not created.
      expect(first.errors).toEqual([{ title: "Set up schema", error: GITHUB_INTERNAL }]);
      expect(first.issues.map((i) => i.title)).toEqual(["Build API", "Build UI"]);
      expect(gh.issues).toHaveLength(3);

      const second = await svc.materialize(input);

      expect(second.issues).toEqual([]);
      expect(second.errors).toBeUndefined();
      expect(second.repaired).toEqual([
        {
          title: "Set up schema",
          issueNumber: 1,
          repairs: ["project item", "PRD sub-issue link", "sprint membership"],
        },
      ]);
      expect(second.skipped.map((s) => s.title)).toEqual(["Build API", "Build UI"]);
      expect(second.dependencies.created.map(edgeOf)).toEqual([
        ["Build API", "Set up schema"],
        ["Build UI", "Set up schema"],
      ]);
      expect(gh.issues).toHaveLength(3);
      expect(gh.blockedBy()).toHaveLength(3);
      expect(gh.addProjectItem).toHaveBeenCalledTimes(3);
      expect(gh.subIssueLinks).toHaveLength(3);
    });

    it("writes only the blocked-by edge GitHub failed, not the edges that stood", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      gh.addIssueBlocker.mockRejectedValueOnce(new Error(GITHUB_INTERNAL));

      const first = await svc.materialize(input);

      expect(first.issues).toHaveLength(3);
      expect(first.dependencies.failed.map((e) => [...edgeOf(e), e.error])).toEqual([
        ["Build API", "Set up schema", GITHUB_INTERNAL],
      ]);
      expect(first.dependencies.created.map(edgeOf)).toEqual([
        ["Build UI", "Set up schema"],
        ["Build UI", "Build API"],
      ]);

      const second = await svc.materialize(input);

      expect(second.issues).toEqual([]);
      expect(second.skipped).toHaveLength(3);
      expect(second.dependencies.created.map(edgeOf)).toEqual([["Build API", "Set up schema"]]);
      expect(second.dependencies.skipped.map(edgeOf)).toEqual([
        ["Build UI", "Set up schema"],
        ["Build UI", "Build API"],
      ]);
      expect(second.dependencies.failed).toEqual([]);
      expect(gh.blockedBy()).toHaveLength(3);
      // The rejected write, then each of the three edges once.
      expect(gh.addIssueBlocker).toHaveBeenCalledTimes(4);
    });

    it("writes no issue while the label a re-run finds them by is missing, so the re-run cannot write them twice", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      const labelled = { ...input, labelPrefix: "plan-x" };
      gh.createLabel.mockRejectedValueOnce(new Error(GITHUB_INTERNAL));

      const first = await svc.materialize(labelled);

      expect(first.labels.failed).toEqual([{ label: "plan-x", error: GITHUB_INTERNAL }]);
      expect(first.issues).toEqual([]);
      expect(first.errors?.map((e) => e.title)).toEqual(["Set up schema", "Build API", "Build UI"]);
      // GitHub drops a label that does not exist, and an issue without it is one the re-run cannot find.
      expect(gh.issues).toEqual([]);

      const second = await svc.materialize(labelled);

      expect(second.errors).toBeUndefined();
      expect(second.issues.map((i) => i.title)).toEqual(["Set up schema", "Build API", "Build UI"]);
      expect(gh.issues).toHaveLength(3);
      expect(gh.issues.every((i) => i.labels.includes("plan-x"))).toBe(true);
    });
  });

  describe("re-running a plan whose tasks lack their milestone, sprint or labels", () => {
    const one = [
      {
        id: "t",
        title: "Set up CI",
        description: "Pipeline",
        priority: "high",
        tags: ["infra"],
      },
    ];
    /** GitHub failed right after it wrote the issue: it carries the label the re-run finds it by, and nothing else. */
    const createdBare = (gh: ReturnType<typeof materializationGitHub>) =>
      gh.createIssue.mockImplementationOnce(async (d) => {
        await gh.writeIssue({
          title: d.title,
          description: d.description,
          labels: ["ai-generated"],
        });
        throw new Error("GitHub 502");
      });

    it("gives it its milestone, its sprint and the labels it lacks, keeping the ones it has", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      createdBare(gh);
      const first = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(first.issues).toEqual([]);
      expect(gh.issues[0]).toMatchObject({ labels: ["ai-generated"], milestoneId: undefined });
      expect(gh.sprintMembers.size).toBe(0);
      // The labels the call created for the plan are gone again (as if its writes never landed).
      gh.labelNames.splice(0, gh.labelNames.length, "ai-generated");
      gh.createLabel.mockClear();

      const second = await svc.materialize({ tasks: one, projectId: "P1" });

      expect(second.errors).toBeUndefined();
      expect(second.issues).toEqual([]);
      expect(second.repaired).toEqual([
        {
          title: "Set up CI",
          issueNumber: 1,
          repairs: [
            "project item",
            "milestone",
            "label phase:1",
            "label priority:high",
            "label infra",
            "sprint membership",
          ],
        },
      ]);
      // One issue update carries the milestone and the labels (the label set it replaces keeps `ai-generated`).
      expect(gh.updateIssue).toHaveBeenCalledTimes(1);
      expect(gh.issues[0].milestoneId).toBe(gh.milestones[0].id);
      expect(gh.issues[0].labels).toEqual(["ai-generated", "phase:1", "priority:high", "infra"]);
      // The labels it lacked do not exist: they are created first, once.
      expect(gh.createLabel.mock.calls.map(([l]) => l.name).sort()).toEqual([
        "infra",
        "phase:1",
        "priority:high",
      ]);
      expect([...(gh.sprintMembers.get(gh.sprints[0].id) ?? [])]).toEqual(["I_1"]);

      // Nothing is left to repair.
      const third = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(third.repaired).toEqual([]);
      expect(third.skipped).toHaveLength(1);
      expect(gh.updateIssue).toHaveBeenCalledTimes(1);
    });

    it("writes only what is missing: a label alone, then a milestone alone, then a sprint alone", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      await svc.materialize({ tasks: one, projectId: "P1" });
      const [issue] = gh.issues;
      const sprintId = gh.sprints[0].id;
      const milestoneId = gh.milestones[0].id;
      const reset = () => {
        gh.updateIssue.mockClear();
        gh.addIssuesToSprint.mockClear();
        gh.createLabel.mockClear();
      };

      reset();
      issue.labels = issue.labels.filter((l) => l !== "priority:high");
      const labelOnly = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(labelOnly.repaired.map((r) => r.repairs)).toEqual([["label priority:high"]]);
      expect(gh.updateIssue).toHaveBeenCalledTimes(1);
      // The milestone it has is not sent again; the labels are the ones it carries plus the missing one.
      expect(gh.updateIssue.mock.calls[0][1]).toEqual({
        labels: expect.arrayContaining(["ai-generated", "phase:1", "infra", "priority:high"]),
      });
      expect(gh.addIssuesToSprint).not.toHaveBeenCalled();
      expect(gh.createLabel).not.toHaveBeenCalled();

      reset();
      issue.milestoneId = undefined;
      const milestoneOnly = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(milestoneOnly.repaired.map((r) => r.repairs)).toEqual([["milestone"]]);
      expect(gh.updateIssue.mock.calls).toEqual([[issue.id, { milestoneId }]]);
      expect(gh.addIssuesToSprint).not.toHaveBeenCalled();

      reset();
      gh.sprintMembers.get(sprintId)?.delete(issue.id);
      const sprintOnly = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(sprintOnly.repaired.map((r) => r.repairs)).toEqual([["sprint membership"]]);
      expect(gh.updateIssue).not.toHaveBeenCalled();
      expect(gh.addIssuesToSprint.mock.calls.map(([d]) => d.issueIds)).toEqual([[issue.id]]);
    });

    it("leaves a milestone the issue was moved to alone", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      await svc.materialize({ tasks: one, projectId: "P1" });
      gh.issues[0].milestoneId = "M_elsewhere";
      gh.updateIssue.mockClear();

      const rerun = await svc.materialize({ tasks: one, projectId: "P1" });

      expect(rerun.repaired).toEqual([]);
      expect(gh.updateIssue).not.toHaveBeenCalled();
      expect(gh.issues[0].milestoneId).toBe("M_elsewhere");
    });

    it("writes nothing when the call before it was clean", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      await svc.materialize({ tasks, projectId: "P1", prd: "10" });
      const writes = [
        gh.createIssue,
        gh.updateIssue,
        gh.createLabel,
        gh.createMilestone,
        gh.createSprint,
        gh.addProjectItem,
        gh.addSubIssue,
        gh.addIssueBlocker,
        gh.addIssuesToSprint,
      ];
      for (const w of writes) w.mockClear();

      const rerun = await svc.materialize({ tasks, projectId: "P1", prd: "10" });

      expect(rerun.skipped).toHaveLength(2);
      expect(rerun.repaired).toEqual([]);
      expect(rerun.errors).toBeUndefined();
      expect(writes.map((w) => w.mock.calls.length)).toEqual(writes.map(() => 0));
    });

    it("reports a repair that GitHub refused and finishes it on the next call", async () => {
      const gh = materializationGitHub();
      const svc = new TaskMaterializationService(gh.pms);
      createdBare(gh);
      await svc.materialize({ tasks: one, projectId: "P1" });
      gh.updateIssue.mockRejectedValueOnce(new Error("GitHub 502"));

      const second = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(second.errors?.map((e) => e.error)).toEqual([
        "Issue #1 exists but could not be given its milestone and labels: GitHub 502",
      ]);
      expect(second.repaired.map((r) => r.repairs)).toEqual([
        ["project item", "sprint membership"],
      ]);

      const third = await svc.materialize({ tasks: one, projectId: "P1" });
      expect(third.errors).toBeUndefined();
      expect(third.repaired.map((r) => r.repairs)).toEqual([
        ["milestone", "label phase:1", "label priority:high", "label infra"],
      ]);
    });
  });

  describe("phase containers", () => {
    const common = [{ id: "t", title: "Set up CI", description: "Pipeline" }];

    it("a second PRD with a closed same-named milestone and ended sprint creates fresh ones and does not attach issues to the old milestone", async () => {
      const gh = materializationGitHub();
      const service = new TaskMaterializationService(gh.pms);
      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      for (const m of gh.milestones) Object.assign(m, { status: "closed" });
      for (const s of gh.sprints) Object.assign(s, { endDate: "2020-01-01T00:00:00.000Z" });
      const oldMilestone = gh.milestones[0]?.id;

      await service.materialize({ tasks: common, projectId: "P1", prd: "20" });

      expect(gh.milestones).toHaveLength(2);
      expect(gh.sprints).toHaveLength(2);
      expect(gh.issues[1]?.milestoneId).toBeDefined();
      expect(gh.issues[1]?.milestoneId).not.toBe(oldMilestone);
    });

    it("re-materializing the same PRD after its milestone was closed creates a numbered one instead of a duplicate-title 422", async () => {
      const gh = materializationGitHub();
      const service = new TaskMaterializationService(gh.pms);
      await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      for (const m of gh.milestones) Object.assign(m, { status: "closed" });
      const closedTitle = gh.milestones[0]?.title;

      const second = await service.materialize({ tasks: common, projectId: "P1", prd: "10" });

      expect(second.errors?.filter((e) => e.title.startsWith("Milestone"))).toBeUndefined();
      expect(gh.milestones).toHaveLength(2);
      expect(gh.milestones[1]?.title).toBe(`${closedTitle} (2)`);

      const third = await service.materialize({ tasks: common, projectId: "P1", prd: "10" });
      expect(gh.milestones).toHaveLength(2);
      expect(third.errors).toBeUndefined();
    });

    it("two concurrent materialize calls with the same input create each issue once", async () => {
      const gh = materializationGitHub();
      const service = new TaskMaterializationService(gh.pms);
      const input = { tasks, projectId: "P1" };

      await Promise.all([service.materialize(input), service.materialize(input)]);

      expect(gh.createIssue).toHaveBeenCalledTimes(tasks.length);
    });
  });
});
