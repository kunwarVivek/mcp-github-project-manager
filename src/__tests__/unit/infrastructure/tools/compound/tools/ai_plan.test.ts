import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ActionOutcome } from "../../../../../../domain/contract";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAiPlan } from "../../../../../../infrastructure/tools/compound/tools/ai_plan/executor";
import { aiPlanTool } from "../../../../../../infrastructure/tools/compound/tools/ai_plan/schema";
import { AIServiceFactory } from "../../../../../../services/ai/AIServiceFactory";
import type { AIResponseMeta } from "../../../../../../services/ai/context/response-meta";
import {
  type FakePMS,
  fakeFactory,
  fakeModel,
  fakePMS,
  makeIssue,
  modelResult,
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

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));
const generate = generateText as unknown as Mock;

interface WithMeta {
  meta: AIResponseMeta;
}
interface Capacity extends WithMeta {
  totalPoints: number;
  teamAvailability: { members: Array<{ name: string; availability: number }> };
}
interface RoadmapData {
  mode?: string;
  createdMilestones?: number;
  changes?: { proposed: unknown[] };
}

/** Run an action the way the dispatcher does: parse the call with the tool's schema first. */
const run = (input: Record<string, unknown>) => executeAiPlan(aiPlanTool.schema.parse(input));
const outcomeOf = (input: Record<string, unknown>) =>
  run(input) as Promise<ActionOutcome<RoadmapData>>;

function useProvider(configured: boolean) {
  const factory = {
    ...fakeFactory(configured ? fakeModel : null),
    getEmbeddingModel: vi.fn().mockReturnValue(null),
  };
  vi.spyOn(AIServiceFactory, "getInstance").mockReturnValue(factory as unknown as AIServiceFactory);
}

const backlogItems = [
  { id: "a", title: "Fix login", points: 3, priority: "high" },
  { id: "b", title: "Dark mode", points: 5, priority: "low", dependencies: ["a"] },
];

const roadmapPlan = {
  roadmap: {
    phases: [{ name: "Foundation", description: "d", duration: "2w", milestones: ["M1"] }],
  },
  milestones: [{ title: "M1", description: "first", dueDate: "2027-01-15", issueIds: ["PVTI_1"] }],
  sprints: [],
};

describe("ai_plan", () => {
  let fake: FakePMS;

  beforeEach(() => {
    generate.mockReset();
    fake = fakePMS({ issues: [makeIssue(1, { title: "Auth service" })] });
    fake.linking.listProjectItems.mockResolvedValue([
      { id: "PVTI_1", contentId: "I_node_1", title: "Auth service", contentType: "ISSUE" },
    ]);
    state.pms = fake.pms;
    useProvider(false);
  });

  describe("pure computation", () => {
    it("honours a member's availabilityPercent and says no model was involved", async () => {
      const capacity = (await run({
        action: "calculate_capacity",
        velocity: 20,
        teamMembers: [{ name: "ada", availabilityPercent: 50 }, { name: "bob" }],
      })) as Capacity;

      const share = (name: string) =>
        capacity.teamAvailability.members.find((m) => m.name === name)?.availability;
      expect(share("ada")).toBe(0.5);
      expect(share("bob")).toBe(1);
      expect(capacity.meta).toMatchObject({ degraded: false, model: null });
    });

    it("feeds the capacity result straight into assess_risk, and works without one", async () => {
      const capacity = (await run({
        action: "calculate_capacity",
        velocity: 20,
        teamMembers: [{ name: "ada" }],
      })) as Capacity;
      const call = { action: "assess_risk", sprintItems: backlogItems };

      expect(aiPlanTool.schema.safeParse({ ...call, capacity }).success).toBe(true);
      const withCapacity = (await run({ ...call, capacity })) as WithMeta;
      const withoutCapacity = (await run(call)) as WithMeta;

      expect(withCapacity.meta.degraded).toBe(true);
      expect(withoutCapacity.meta.degraded).toBe(true);
    });

    it("turns a generated roadmap into visualization data without reshaping it", async () => {
      const roadmap = (await run({
        action: "generate_roadmap",
        requirements: "Users can sign up\nUsers can pay\nAdmins can refund payments",
      })) as WithMeta;

      expect(roadmap.meta.degraded).toBe(true);
      const parsed = aiPlanTool.schema.safeParse({ action: "generate_visualization", roadmap });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      const viz = (await run({ action: "generate_visualization", roadmap })) as WithMeta & {
        phases: unknown[];
      };
      expect(viz.phases.length).toBeGreaterThan(0);
      expect(viz.meta).toMatchObject({ degraded: false, model: null });
    });
  });

  it("answers a model-backed read with its heuristic and flags it degraded when no provider is configured", async () => {
    const ranked = (await run({
      action: "prioritize_backlog",
      backlogItems,
      sprintCapacity: 8,
    })) as WithMeta;

    expect(ranked.meta).toMatchObject({ degraded: true, model: null });
  });

  describe("plan_project_roadmap", () => {
    const args = { action: "plan_project_roadmap", projectId: "P", projectTitle: "Platform" };

    it("fails fast with AI_UNAVAILABLE before reading the project", async () => {
      const outcome = await outcomeOf(args);

      expect(outcome).toMatchObject({ ok: false, code: "AI_UNAVAILABLE" });
      expect(fake.linking.listProjectItems).not.toHaveBeenCalled();
    });

    it("previews the milestones, then the recommended apply call creates and assigns them", async () => {
      useProvider(true);
      generate.mockResolvedValue(modelResult(roadmapPlan));

      const preview = await outcomeOf(args);

      expect(preview.ok).toBe(true);
      expect(preview.data).toMatchObject({ mode: "preview", createdMilestones: 0 });
      expect(preview.data?.changes?.proposed.length).toBeGreaterThan(0);
      expect(fake.milestones.createMilestone).not.toHaveBeenCalled();
      const [apply] = preview.nextActions;
      expect(apply).toMatchObject({ tool: "ai_plan", effect: "write" });
      expect(aiPlanTool.schema.safeParse(apply.args).success).toBe(true);

      const applied = await outcomeOf(apply.args);

      expect(applied.ok).toBe(true);
      expect(applied.data).toMatchObject({ mode: "applied", createdMilestones: 1 });
      expect(fake.milestones.createMilestone).toHaveBeenCalledTimes(1);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", { milestoneId: "M_M1" });
    });

    it("lists the issue it could not assign instead of reporting success (PARTIAL_FAILURE)", async () => {
      useProvider(true);
      generate.mockResolvedValue(modelResult(roadmapPlan));
      fake.issues.updateIssue.mockRejectedValue(new Error("422 unprocessable"));

      const outcome = await outcomeOf({ ...args, apply: true });

      expect(outcome).toMatchObject({
        ok: false,
        code: "PARTIAL_FAILURE",
        failures: [{ target: "issue:PVTI_1", reason: "422 unprocessable" }],
      });
      expect(outcome.data?.createdMilestones).toBe(1);
    });
  });

  describe("the input guard", () => {
    it("requires what the service needs instead of letting it compute with undefined", () => {
      expect(
        explainInvalidCall(aiPlanTool, { action: "prioritize_backlog", backlogItems })
      ).toMatch(/Missing required parameter 'sprintCapacity'/);
      expect(
        explainInvalidCall(aiPlanTool, { action: "suggest_composition", backlogItems })
      ).toMatch(/Missing required parameter 'velocity'/);
      expect(explainInvalidCall(aiPlanTool, { action: "calculate_capacity" })).toMatch(
        /teamMembers/
      );
    });

    it("rejects an unknown parameter, and a roadmap action that mixes in project parameters", () => {
      expect(
        explainInvalidCall(aiPlanTool, {
          action: "generate_roadmap",
          requirements: "x",
          projectId: "PVT_1",
        })
      ).toMatch(/Unknown parameter 'projectId'/);
    });

    it("refuses a historical sprint whose dates are not dates", () => {
      const message = explainInvalidCall(aiPlanTool, {
        action: "calculate_capacity",
        teamMembers: [{ name: "ada" }],
        historicalSprints: [
          {
            sprintId: "s1",
            startDate: "last week",
            endDate: "2026-01-14",
            plannedPoints: 10,
            completedPoints: 8,
          },
        ],
      });

      expect(message).toMatch(/ISO 8601/);
    });
  });
});
