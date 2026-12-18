import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import type { AIServiceError } from "../../../../services/ai/context/response-meta";
import { RoadmapPlanningService } from "../../../../services/RoadmapPlanningService";
import {
  type FakePMS,
  fakeFactory,
  fakePMS,
  makeIssue,
  modelResult,
  serveProjectItems,
} from "./context/harness";

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));

const generate = generateText as unknown as Mock;

const item = (n: number, title = `Item ${n}`) => ({
  id: `PVTI_${n}`,
  contentId: `I_node_${n}`,
  title,
  contentType: "ISSUE",
});

function plan(over: { milestoneIssueIds?: string[]; sprintIssueIds?: string[] } = {}) {
  return {
    roadmap: {
      phases: [{ name: "Foundation", description: "d", duration: "2w", milestones: ["M1"] }],
    },
    milestones: [
      {
        title: "M1",
        description: "first",
        dueDate: "2027-01-15",
        issueIds: over.milestoneIssueIds ?? ["PVTI_1"],
      },
    ],
    sprints: [
      {
        title: "S1",
        description: "s",
        startDate: "2026-12-07",
        endDate: "2026-12-21",
        issueIds: over.sprintIssueIds ?? ["PVTI_1"],
      },
    ],
  };
}

describe("RoadmapPlanningService", () => {
  let fake: FakePMS;
  const make = (factory = fakeFactory()) =>
    new RoadmapPlanningService(factory as unknown as AIServiceFactory, fake.pms);
  const generateParams = { projectId: "P", projectTitle: "Platform" };

  beforeEach(() => {
    generate.mockReset();
    fake = fakePMS({
      issues: [
        makeIssue(1, { title: "Auth service", labels: ["backend", "priority:high"] }),
        makeIssue(2, { title: "Login page", labels: ["frontend"] }),
      ],
    });
    fake.linking.listProjectItems.mockResolvedValue([
      item(1, "Auth service"),
      item(2, "Login page"),
    ]);
  });

  describe("generateRoadmap", () => {
    it("grounds the prompt on each project item's real labels, the open milestones and the current sprint", async () => {
      fake.milestones.listMilestones.mockResolvedValue([
        { title: "Beta", dueDate: "2027-02-01T00:00:00Z" },
      ]);
      fake.sprints.getCurrentSprint.mockResolvedValue({
        title: "Sprint 7",
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-14T00:00:00Z",
        issueDetails: [],
      });
      generate.mockResolvedValue(modelResult(plan()));

      const result = await make().generateRoadmap(generateParams);

      const prompt = generate.mock.calls[0][0].prompt as string;
      expect(prompt).toContain("Auth service (ID: PVTI_1) — #1");
      expect(prompt).toContain("labels: backend, priority:high");
      expect(prompt).toContain("Beta — due 2027-02-01");
      expect(prompt).toContain('Current sprint "Sprint 7"');
      expect(result.meta.groundedOn.map((s) => s.source)).toEqual(
        expect.arrayContaining(["project", "milestones", "sprint"])
      );
      expect(result.itemsConsidered).toEqual({ included: 2, total: 2 });
    });

    it("reports a project larger than the item read cap as truncated, with its real total", async () => {
      serveProjectItems(
        fake,
        Array.from({ length: 230 }, (_, i) => item(i + 1))
      );
      generate.mockResolvedValue(modelResult(plan()));

      const result = await make().generateRoadmap(generateParams);

      expect(generate.mock.calls[0][0].prompt).toContain("PROJECT ITEMS (230 total");
      expect(result.itemsConsidered.total).toBe(230);
      expect(result.meta.groundedOn.find((s) => s.source === "project")?.truncated).toBe(true);
    });

    it("drops issue ids the model invented so they can never reach a write, and reports them", async () => {
      generate.mockResolvedValue(
        modelResult(
          plan({
            milestoneIssueIds: ["PVTI_1", "PVTI_ghost"],
            sprintIssueIds: ["PVTI_2", "PVTI_ghost", "PVTI_x"],
          })
        )
      );

      const result = await make().generateRoadmap(generateParams);

      expect(result.milestones[0].issueIds).toEqual(["PVTI_1"]);
      expect(result.sprints[0].issueIds).toEqual(["PVTI_2"]);
      expect(result.discardedIssueIds.sort()).toEqual(["PVTI_ghost", "PVTI_x"]);
    });

    it("states the token usage and model of the call", async () => {
      generate.mockResolvedValue(modelResult(plan(), { input: 900, output: 300 }));

      const { meta } = await make().generateRoadmap(generateParams);

      expect(meta).toMatchObject({
        degraded: false,
        model: "test-model-1",
        usage: { inputTokens: 900, outputTokens: 300 },
      });
    });

    it("rejects an empty project before spending a model call", async () => {
      fake.linking.listProjectItems.mockResolvedValue([]);

      await expect(make().generateRoadmap(generateParams)).rejects.toThrow(/No issues found/);
      expect(generate).not.toHaveBeenCalled();
    });

    it("types a missing model as AI_UNAVAILABLE (meta.degraded=true) and reads nothing from GitHub", async () => {
      const error = (await make(fakeFactory(null))
        .generateRoadmap(generateParams)
        .catch((e: unknown) => e)) as AIServiceError;

      expect(error.code).toBe("AI_UNAVAILABLE");
      expect(error.meta.degraded).toBe(true);
      expect(fake.linking.listProjectItems).not.toHaveBeenCalled();
    });

    it("types a failed model call as AI_CALL_FAILED", async () => {
      generate.mockRejectedValue(new Error("context length exceeded"));

      const error = (await make()
        .generateRoadmap(generateParams)
        .catch((e: unknown) => e)) as AIServiceError;

      expect(error.code).toBe("AI_CALL_FAILED");
      expect(error.meta.degraded).toBe(true);
    });

    it("keeps planning from titles alone, and says so, when issue details cannot be read", async () => {
      fake.issues.listIssuesPage.mockRejectedValue(new Error("502"));
      generate.mockResolvedValue(modelResult(plan()));

      const result = await make().generateRoadmap(generateParams);

      expect(result.meta.groundingGaps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: "project", reason: expect.stringContaining("502") }),
        ])
      );
    });
  });

  describe("createRoadmapInGitHub", () => {
    const roadmap = {
      milestones: [
        {
          title: "M1",
          description: "first",
          dueDate: "2027-01-15",
          issueIds: ["PVTI_1", "PVTI_2"],
        },
      ],
    };

    it("previews by default: lists every milestone and assignment and writes nothing", async () => {
      const result = await make().createRoadmapInGitHub({ projectId: "P", roadmap });

      expect(fake.milestones.createMilestone).not.toHaveBeenCalled();
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(result.mode).toBe("preview");
      expect(result.createdMilestones).toBe(0);
      expect(result.changes.proposed.map((c) => c.op)).toEqual([
        "create_milestone",
        "assign_milestone",
        "assign_milestone",
      ]);
    });

    it("with apply: true creates the milestone and assigns the real issues (item id resolved to issue id)", async () => {
      const result = await make().createRoadmapInGitHub({ projectId: "P", roadmap, apply: true });

      expect(fake.milestones.createMilestone).toHaveBeenCalledWith(
        expect.objectContaining({ title: "M1", dueDate: "2027-01-15" })
      );
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", { milestoneId: "M_M1" });
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_2", { milestoneId: "M_M1" });
      expect(result).toMatchObject({
        mode: "applied",
        createdMilestones: 1,
        updatedIssues: 2,
        failures: [],
      });
    });

    it("reports each issue that is not in the project and each failed write, per target", async () => {
      fake.issues.updateIssue.mockImplementation(async (id: string) => {
        if (id === "I_node_2") throw new Error("403");
        return makeIssue(1);
      });

      const result = await make().createRoadmapInGitHub({
        projectId: "P",
        roadmap: {
          milestones: [{ ...roadmap.milestones[0], issueIds: ["PVTI_1", "PVTI_2", "PVTI_zzz"] }],
        },
        apply: true,
      });

      expect(result.updatedIssues).toBe(1);
      expect(result.failures).toEqual(
        expect.arrayContaining([
          { target: "issue:PVTI_zzz", reason: "Issue is not an item of this project" },
          { target: "issue:PVTI_2", reason: "403" },
        ])
      );
    });

    it("does not assign anything to a milestone that failed to create", async () => {
      fake.milestones.createMilestone.mockRejectedValue(new Error("422 already exists"));

      const result = await make().createRoadmapInGitHub({ projectId: "P", roadmap, apply: true });

      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(result.createdMilestones).toBe(0);
      expect(result.failures).toEqual([{ target: "milestone:M1", reason: "422 already exists" }]);
    });

    it("says so when the project items could not be read instead of silently skipping assignments", async () => {
      fake.linking.listProjectItems.mockRejectedValue(new Error("graphql down"));

      const result = await make().createRoadmapInGitHub({ projectId: "P", roadmap, apply: true });

      expect(result.failures[0]).toEqual({ target: "project:P", reason: "graphql down" });
      expect(result.createdMilestones).toBe(1);
      expect(result.updatedIssues).toBe(0);
    });
  });
});
