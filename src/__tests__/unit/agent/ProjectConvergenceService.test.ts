import { describe, expect, it, vi } from "vitest";
import type { WorkProduct } from "../../../domain/agent-orchestration-types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../../infrastructure/github/repositories/GitHubProjectItemRepository";
import {
  type ConvergeEffects,
  ProjectConvergenceService,
} from "../../../services/agent/ProjectConvergenceService";

function issue(number: number, over: Partial<ProjectIssueItem> = {}): ProjectIssueItem {
  return {
    itemId: `i${number}`,
    number,
    title: `Issue ${number}`,
    state: "OPEN",
    body: "",
    labels: [],
    ...over,
  };
}

function product(number: number, over: Partial<WorkProduct> = {}): WorkProduct {
  return {
    id: `wp-${number}`,
    agentId: "a",
    taskId: String(number),
    commitShas: [],
    filesChanged: ["x.ts"],
    summary: "s",
    submittedAt: "2026-01-01T00:00:00Z",
    testResults: { passed: 3, failed: 0, skipped: 0, total: 3 },
    ...over,
  };
}

function service(items: ProjectIssueItem[], products: Record<number, WorkProduct[] | Error> = {}) {
  const factory = {
    createProjectItemRepository: () => ({ listAllIssueItems: async () => items }),
  } as unknown as GitHubRepositoryFactory;
  return new ProjectConvergenceService(factory, {
    listForIssue: async (n: number) => {
      const found = products[n];
      if (found instanceof Error) throw found;
      return found ?? [];
    },
  });
}

const effects = (): ConvergeEffects => ({
  settle: vi.fn(async () => {}),
  createFixSubtask: vi.fn(async () => ({ number: 99, nodeId: "node-99" })),
  addToProject: vi.fn(async () => {}),
});

describe("ProjectConvergenceService.planIteration", () => {
  it("does not tell the orchestrator to assign issues agents are already working on", async () => {
    const plan = await service([
      issue(1, { claimedBy: "agent-a", agentStatus: "in_progress" }),
      issue(2),
    ]).planIteration("p", 1, 10);

    expect(plan.progress).toMatchObject({ inProgress: 1, unclaimed: 1 });
    expect(plan.nextActions).toEqual([
      "Run smart_assign to assign 1 unclaimed issue(s) to idle agents",
    ]);
  });

  it("suggests waiting, not smart_assign, when everything open is claimed", async () => {
    const plan = await service([issue(1, { claimedBy: "agent-a" })]).planIteration("p", 1, 10);

    expect(plan.nextActions?.join(" ")).not.toContain("smart_assign");
    expect(plan.nextActions?.[0]).toContain("in progress");
  });

  it("surfaces unreadable work products instead of dropping them", async () => {
    const plan = await service([issue(1)], { 1: new Error("api down") }).planIteration("p", 1, 10);

    expect(plan.progress?.unknown).toBe(1);
    expect(plan.errors).toEqual([
      expect.objectContaining({ issue: 1, step: "list_work_products" }),
    ]);
  });

  it("is done when nothing is open", async () => {
    const plan = await service([issue(1, { state: "CLOSED" })]).planIteration("p", 1, 10);

    expect(plan).toMatchObject({ done: true, closedCount: 1 });
  });
});

describe("ProjectConvergenceService.convergeProject", () => {
  const items = [
    issue(1, { agentStatus: "review" }),
    issue(2, { agentStatus: "review" }),
    issue(3),
  ];
  const products = {
    1: [product(1)],
    2: [product(2, { testResults: { passed: 1, failed: 2, skipped: 0, total: 3 } })],
  };

  it("dry run decides but writes nothing", async () => {
    const fx = effects();

    const report = await service(items, products).convergeProject(
      { projectId: "p", dryRun: true },
      fx
    );

    expect(report.approved.map((a) => a.issue)).toEqual([1]);
    expect(report.rejected.map((r) => r.issue)).toEqual([2]);
    expect(fx.settle).not.toHaveBeenCalled();
    expect(fx.createFixSubtask).not.toHaveBeenCalled();
  });

  it("approves, rejects and decomposes for real", async () => {
    const fx = effects();

    const report = await service(items, products).convergeProject({ projectId: "p" }, fx);

    expect(fx.settle).toHaveBeenCalledTimes(2);
    expect(report.decomposed).toEqual([{ parent: 2, subtasks: [99] }]);
    expect(fx.addToProject).toHaveBeenCalledWith("p", "node-99");
    expect(report.errors).toEqual([]);
  });

  it("reports a failed approval as an error and does not count it approved", async () => {
    const fx = effects();
    (fx.settle as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("cannot close"));

    const report = await service(items, products).convergeProject({ projectId: "p" }, fx);

    expect(report.approved).toEqual([]);
    expect(report.errors).toEqual([
      expect.objectContaining({ issue: 1, step: "approve", message: "cannot close" }),
    ]);
  });

  it("reports decompose and project-add failures instead of swallowing them", async () => {
    const fx = effects();
    (fx.addToProject as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("no permission"));

    const report = await service(items, products).convergeProject({ projectId: "p" }, fx);

    expect(report.decomposed).toEqual([{ parent: 2, subtasks: [99] }]);
    expect(report.errors.map((e) => e.step)).toEqual(["add_fix_subtask_to_project"]);
  });

  it("leaves an in-progress rework alone even though its old work product passed", async () => {
    const rework = [issue(1, { agentStatus: "in_progress", claimedBy: "agent-a" })];
    const fx = effects();

    const report = await service(rework, { 1: [product(1)] }).convergeProject(
      { projectId: "p" },
      fx
    );

    expect(fx.settle).not.toHaveBeenCalled();
    expect(report.approved).toEqual([]);
    expect(report.unchanged).toEqual([expect.objectContaining({ issue: 1 })]);
    expect(report.unchanged[0]?.reason).toContain("in_progress");
  });

  it("settles only issues in review: a released (unclaimed) leftover product is not a submission", async () => {
    const mixed = [
      issue(1, { agentStatus: "review" }),
      issue(2, { agentStatus: "unclaimed" }),
      issue(3, { agentStatus: "in_progress", claimedBy: "a" }),
    ];
    const fx = effects();

    const report = await service(mixed, {
      1: [product(1)],
      2: [product(2)],
      3: [product(3)],
    }).convergeProject({ projectId: "p" }, fx);

    expect(report.approved.map((a) => a.issue)).toEqual([1]);
    expect(fx.settle).toHaveBeenCalledTimes(1);
    expect(report.unchangedCount).toBe(2);
  });

  it("does not add a reused Fix subtask to the board again and reports a failed blocker link", async () => {
    const fx = effects();
    (fx.createFixSubtask as ReturnType<typeof vi.fn>).mockResolvedValue({
      number: 99,
      nodeId: "node-99",
      reused: true,
      linkError: "dependencies API unavailable",
    });

    const report = await service(items, products).convergeProject({ projectId: "p" }, fx);

    expect(fx.addToProject).not.toHaveBeenCalled();
    expect(report.errors).toEqual([
      expect.objectContaining({ issue: 2, step: "link_fix_subtask_blocker" }),
    ]);
  });

  it("planIteration does not count a leftover product on an in-progress issue as a submission", async () => {
    const plan = await service([issue(1, { agentStatus: "in_progress", claimedBy: "a" })], {
      1: [product(1)],
    }).planIteration("p", 1, 10);

    expect(plan.progress).toMatchObject({ inProgress: 1, passing: 0, withWorkProduct: 0 });
    expect(plan.nextActions?.join(" ")).not.toContain("auto-approve");
  });

  it("caps the unchanged list but keeps the full count", async () => {
    const many = Array.from({ length: 30 }, (_, i) => issue(i + 1));

    const report = await service(many).convergeProject({ projectId: "p", dryRun: true }, effects());

    expect(report.unchanged).toHaveLength(20);
    expect(report.unchangedCount).toBe(30);
  });
});
