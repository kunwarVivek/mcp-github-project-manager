import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PRDDocument } from "../../../../../../domain/ai-types";
import type { ActionOutcome, ListResult } from "../../../../../../domain/contract";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAiGenerate } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/executor";
import { aiGenerateTool } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/schema";
import { AIServiceFactory } from "../../../../../../services/ai/AIServiceFactory";
import { PRD_LABEL } from "../../../../../../services/ai/context/PRDStore";
import {
  type AIResponseMeta,
  currentRecorder,
} from "../../../../../../services/ai/context/response-meta";
import type { NextTaskResult } from "../../../../../../services/NextTaskService";
import { TaskGenerationService } from "../../../../../../services/TaskGenerationService";
import {
  type FakePMS,
  fakeFactory,
  fakeModel,
  fakePMS,
  makeIssue,
} from "../../../../services/ai/context/harness";

const state = vi.hoisted(() => ({ pms: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => {
  const getPMS = () => state.pms;
  return {
    getPMS,
    memoOnPMS: <T>(build: (pms: unknown) => T) => {
      let cached: { pms: unknown; service: T } | undefined;
      return () => {
        const pms = getPMS();
        if (!cached || cached.pms !== pms) cached = { pms, service: build(pms) };
        return cached.service;
      };
    },
  };
});

const processor = vi.hoisted(() => ({ generatePRDFromIdea: vi.fn(), enhancePRD: vi.fn() }));
vi.mock("../../../../../../services/ai/AITaskProcessor", () => ({
  AITaskProcessor: vi.fn().mockImplementation(function () {
    return processor;
  }),
}));

vi.mock("../../../../../../infrastructure/tools/tool-factory", () => ({
  createGitHubFactory: () => ({}),
}));

const nextTask = vi.hoisted(() => ({ recommend: vi.fn() }));
vi.mock("../../../../../../services/NextTaskService", () => ({
  NextTaskService: vi.fn().mockImplementation(function () {
    return nextTask;
  }),
}));

const prd = (): PRDDocument =>
  ({
    id: "prd-1",
    title: "Checkout",
    version: "1.0.0",
    overview: "A faster checkout",
    objectives: ["Ship"],
    scope: { inScope: [], outOfScope: [], assumptions: [], constraints: [] },
    targetUsers: [],
    userJourney: "j",
    features: [],
    technicalRequirements: [],
    timeline: "Q1",
    milestones: [],
    successMetrics: [],
    aiGenerated: true,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    author: "ai",
    stakeholders: [],
    tags: [],
  }) as PRDDocument;

/** The slice of an outcome's `data` these tests read. */
interface Data {
  mode?: string;
  issueNumber?: string;
  markdown?: string;
  meta?: AIResponseMeta;
  changes?: { proposed: unknown[]; applied: unknown[] };
  plan?: unknown[];
}

/** Run an action the way the dispatcher does: parse the call with the tool's schema first. */
const call = (input: Record<string, unknown>) =>
  executeAiGenerate(aiGenerateTool.schema.parse(input)) as Promise<ActionOutcome<Data>>;

function useProvider(configured: boolean) {
  const factory = fakeFactory(configured ? fakeModel : null);
  vi.spyOn(AIServiceFactory, "getInstance").mockReturnValue(factory as unknown as AIServiceFactory);
}

const draftArgs = {
  action: "draft_prd",
  projectIdea: "A faster checkout for returning customers",
  projectName: "Checkout",
  author: "vivek",
};

describe("ai_generate", () => {
  let fake: FakePMS;

  beforeEach(() => {
    processor.generatePRDFromIdea.mockReset();
    processor.enhancePRD.mockReset();
    processor.generatePRDFromIdea.mockImplementation(async () => {
      currentRecorder()?.recordCall(fakeModel, {
        inputTokens: { total: 400 },
        outputTokens: { total: 90 },
      });
      return prd();
    });
    fake = fakePMS({
      issues: [
        makeIssue(42, {
          title: "PRD: Checkout",
          labels: [PRD_LABEL],
          description: "<!-- mcp-gpm:prd id=prd-1 version=1.4.0 -->\n# Checkout\nold",
        }),
        makeIssue(7, { title: "A bug", labels: ["bug"] }),
      ],
    });
    // A PRD with no materialized tasks yet has no sub-issues.
    Object.assign(fake.pms, {
      subIssues: {
        listSubIssues: vi.fn(async () => ({
          subIssues: [],
          summary: { total: 0, completed: 0, percentCompleted: 0 },
          pageInfo: { hasNextPage: false },
          totalCount: 0,
        })),
      },
    });
    state.pms = fake.pms;
    useProvider(true);
  });

  describe("PRD as an issue", () => {
    it("previews a draft without creating anything and offers the apply call", async () => {
      const outcome = await call(draftArgs);

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ mode: "preview" });
      expect(outcome.data?.issueNumber).toBeUndefined();
      expect(outcome.data?.meta).toMatchObject({ degraded: false, model: "test-model-1" });
      expect(fake.issues.createIssue).not.toHaveBeenCalled();
      const [apply] = outcome.nextActions;
      expect(apply).toMatchObject({ tool: "ai_generate", effect: "write" });
      expect(aiGenerateTool.schema.safeParse(apply.args).success).toBe(true);
    });

    it("stores the PRD as a labelled issue on apply, returns its number and points at the next steps", async () => {
      const outcome = await call({ ...draftArgs, apply: true });

      expect(outcome.ok).toBe(true);
      expect(fake.issues.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({ title: "PRD: Checkout", labels: [PRD_LABEL] })
      );
      expect(outcome.data?.issueNumber).toBe("900");
      expect(outcome.nextActions.map((n) => (n.args as { action: string }).action)).toEqual([
        "get_prd",
        "generate_tasks",
      ]);
      for (const next of outcome.nextActions) {
        expect(aiGenerateTool.schema.safeParse(next.args).success).toBe(true);
        expect(next.args).toMatchObject({ prd: "900" });
      }
    });

    it("answers ok:false WRITE_FAILED, without a PRD number, when the issue cannot be created", async () => {
      fake.issues.createIssue.mockRejectedValue(new Error("403"));

      const outcome = await call({ ...draftArgs, apply: true });

      expect(outcome).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        failures: [{ target: "prd:new", reason: "403" }],
      });
      expect(outcome.data?.issueNumber).toBeUndefined();
      expect(outcome.nextActions).toEqual([]);
    });

    it("reads a stored PRD back by issue number", async () => {
      const outcome = await call({ action: "get_prd", prd: "42" });

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ issueNumber: "42", title: "PRD: Checkout" });
      expect(outcome.data?.markdown).toContain("# Checkout");
    });

    it.each([
      ["7", "NOT_A_PRD"],
      ["404", "PRD_NOT_FOUND"],
    ])("refuses PRD #%s with the stable code %s", async (reference, code) => {
      const outcome = await call({ action: "get_prd", prd: reference });

      expect(outcome).toMatchObject({ ok: false, code });
      expect(outcome.failures?.[0]?.reason).toMatch(new RegExp(`#${reference}`));
    });

    it("revises a stored PRD in preview, then writes it back to the same issue on apply", async () => {
      processor.enhancePRD.mockResolvedValue({ ...prd(), overview: "Better overview" });

      const preview = await call({ action: "revise_prd", prd: "42", enhancementType: "technical" });
      expect(preview.ok).toBe(true);
      expect(preview.data?.markdown).toContain("Better overview");
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();

      const applied = await call({
        action: "revise_prd",
        prd: "42",
        enhancementType: "technical",
        apply: true,
      });
      expect(applied.ok).toBe(true);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("42", {
        description: expect.stringContaining("Better overview"),
      });
    });

    it("refuses a PRD id that is not an issue-number digit string and says what is expected", () => {
      for (const prdId of ["issue-42", "#42", 42]) {
        expect(explainInvalidCall(aiGenerateTool, { action: "get_prd", prd: prdId })).toMatch(
          /digit string such as "42"|must be string/
        );
      }
    });
  });

  describe("without an AI provider", () => {
    it.each([
      draftArgs,
      { action: "revise_prd", prd: "42" },
      { action: "generate_tasks", prd: "42" },
      {
        action: "analyze_complexity",
        taskTitle: "Add login",
        taskDescription: "Users must be able to log in",
      },
      {
        action: "expand_task",
        taskTitle: "Add login",
        taskDescription: "Users must be able to log in",
        currentComplexity: 7,
      },
      {
        action: "add_feature",
        featureIdea: "Single sign-on",
        description: "Let enterprise users log in with their identity provider",
        requestedBy: "pm",
      },
    ])(
      "$action fails fast with AI_UNAVAILABLE and degraded meta, touching nothing",
      async (args) => {
        useProvider(false);

        const outcome = await call(args);

        expect(outcome).toMatchObject({
          ok: false,
          code: "AI_UNAVAILABLE",
          data: { meta: { degraded: true, model: null } },
        });
        expect(processor.generatePRDFromIdea).not.toHaveBeenCalled();
        expect(fake.issues.createIssue).not.toHaveBeenCalled();
        expect(fake.issues.getIssue).not.toHaveBeenCalled();
      }
    );
  });

  describe("task plans", () => {
    const task = {
      id: "t1",
      title: "Build checkout form",
      description: "A form",
      complexity: 4,
      estimatedHours: 8,
      priority: "high",
      status: "pending",
      dependencies: [{ id: "t0", type: "blocks", description: "needs the API" }],
      acceptanceCriteria: [{ id: "ac-0", description: "validates the card", completed: false }],
      tags: ["frontend"],
      subtasks: [],
      aiGenerated: true,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    };

    it("generates tasks from the PRD issue and the result can be materialized unchanged", async () => {
      const generate = vi
        .spyOn(TaskGenerationService.prototype, "generateTasksFromPRD")
        .mockImplementation(async () => {
          currentRecorder()?.recordCall(fakeModel, {
            inputTokens: { total: 11 },
            outputTokens: { total: 2 },
          });
          return [task] as never;
        });

      const result = (await executeAiGenerate(
        aiGenerateTool.schema.parse({ action: "generate_tasks", prd: "42", maxTasks: 5 })
      )) as { source: Record<string, unknown>; tasks: unknown[]; meta: AIResponseMeta };

      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({ prd: expect.stringContaining("# Checkout"), maxTasks: 5 })
      );
      expect(result.source).toMatchObject({ issueNumber: "42" });
      expect(result.source).not.toHaveProperty("markdown");
      expect(result.meta.usage).toEqual({ inputTokens: 11, outputTokens: 2 });
      expect(
        aiGenerateTool.schema.safeParse({
          action: "materialize_tasks",
          projectId: "PVT_1",
          tasks: result.tasks,
        }).success
      ).toBe(true);
    });

    describe("PRD linkage", () => {
      const listSubIssues = vi.fn();
      beforeEach(() => {
        listSubIssues.mockReset();
        Object.assign(fake.pms, { subIssues: { listSubIssues } });
      });

      it("generate_tasks returns a materialize_tasks call, valid for the tool, carrying the PRD and the plan", async () => {
        vi.spyOn(TaskGenerationService.prototype, "generateTasksFromPRD").mockResolvedValue([
          task,
        ] as never);

        const result = (await executeAiGenerate(
          aiGenerateTool.schema.parse({ action: "generate_tasks", prd: "42", projectId: "PVT_1" })
        )) as {
          tasks: unknown[];
          nextActions: Array<{ tool: string; args: Record<string, unknown>; effect: string }>;
        };

        const next = result.nextActions.find(
          (n) => (n.args as { action: string }).action === "materialize_tasks"
        );
        expect(next?.tool).toBe("ai_generate");
        expect(next?.args).toMatchObject({ projectId: "PVT_1", prd: "42", dryRun: true });
        expect(next?.args.tasks).toEqual(result.tasks);
        expect(aiGenerateTool.schema.safeParse(next?.args).success).toBe(true);
      });

      it("without a project id the recommended call says what to fill in instead of omitting the step", async () => {
        vi.spyOn(TaskGenerationService.prototype, "generateTasksFromPRD").mockResolvedValue([
          task,
        ] as never);

        const result = (await executeAiGenerate(
          aiGenerateTool.schema.parse({ action: "generate_tasks", prd: "42" })
        )) as { nextActions: Array<{ reason: string; args: Record<string, unknown> }> };

        expect(result.nextActions[0]?.reason).toContain("project");
        expect(result.nextActions[0]?.args.prd).toBe("42");
      });

      it("get_prd lists the tasks materialized from the PRD", async () => {
        listSubIssues.mockResolvedValue({
          subIssues: [
            { id: "I_1", number: 101, title: "Build API", state: "OPEN", url: "https://x/101" },
            { id: "I_2", number: 102, title: "Build form", state: "CLOSED", url: "https://x/102" },
          ],
          summary: { total: 2, completed: 1, percentCompleted: 50 },
          pageInfo: { hasNextPage: false },
          totalCount: 2,
        });

        const outcome = await call({ action: "get_prd", prd: "42" });

        expect(listSubIssues).toHaveBeenCalledWith(42, 100);
        expect(outcome.ok).toBe(true);
        expect(outcome.data).toMatchObject({
          issueNumber: "42",
          tasks: [
            { issueNumber: "101", title: "Build API", state: "OPEN" },
            { issueNumber: "102", title: "Build form", state: "CLOSED" },
          ],
          taskSummary: { total: 2, completed: 1 },
        });
      });
    });

    it("materialize_tasks with dryRun returns the plan, writes nothing and offers the real run", async () => {
      const outcome = await call({
        action: "materialize_tasks",
        projectId: "PVT_1",
        dryRun: true,
        tasks: [
          { id: "t0", title: "API", description: "The API" },
          { id: "t1", title: "Form", description: "The form", dependencies: [{ id: "t0" }] },
        ],
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ dryRun: true });
      expect(outcome.data?.plan).toHaveLength(2);
      expect(fake.issues.createIssue).not.toHaveBeenCalled();
      expect(fake.milestones.createMilestone).not.toHaveBeenCalled();
      const [real] = outcome.nextActions;
      expect(real.args).toMatchObject({ action: "materialize_tasks", dryRun: false });
      expect(aiGenerateTool.schema.safeParse(real.args).success).toBe(true);
    });
  });

  describe("get_next_task", () => {
    const recommendation = (n: number) => ({
      id: `issue_${n}`,
      title: `Task ${n}`,
      description: "long body",
      status: "open",
      priority: "high" as const,
      assignees: ["ada"],
      dependencies: [],
      tags: [],
      reason: "highest priority",
    });
    const ranked: NextTaskResult = {
      recommendations: [recommendation(1), recommendation(2)],
      candidateCount: 6,
      blockedCount: 1,
      source: "project",
    };

    beforeEach(() => {
      nextTask.recommend.mockResolvedValue(ranked);
    });

    it("says there are more eligible tasks than it returned instead of looking complete", async () => {
      const list = (await executeAiGenerate(
        aiGenerateTool.schema.parse({ action: "get_next_task", projectId: "PVT_1", limit: 2 })
      )) as ListResult<Record<string, unknown>>;

      expect(list.total).toBe(5);
      expect(list.pageInfo.hasMore).toBe(true);
      expect(list.truncated).toBe(true);
      expect(list.view).toBe("summary");
      expect(list.items[0]).not.toHaveProperty("description");
      expect(list.items[0]).toMatchObject({ id: "issue_1", reason: "highest priority" });
    });

    it("returns every field in the detail view", async () => {
      const list = (await executeAiGenerate(
        aiGenerateTool.schema.parse({ action: "get_next_task", view: "detail" })
      )) as ListResult<Record<string, unknown>>;

      expect(list.items[0]).toMatchObject({ description: "long body", assignees: ["ada"] });
    });
  });

  it("rejects the retired PRD actions and parameters the action does not take", () => {
    expect(explainInvalidCall(aiGenerateTool, { action: "draft_prd", projectIdea: "x" })).toMatch(
      /Missing required parameter 'projectName'/
    );
    expect(
      explainInvalidCall(aiGenerateTool, {
        action: "generate_tasks",
        prd: "42",
        prdContent: "pasted again",
      })
    ).toMatch(/Unknown parameter 'prdContent'/);
    expect(aiGenerateTool.schema.safeParse({ action: "parse_prd", prdContent: "x" }).success).toBe(
      false
    );
  });
});
