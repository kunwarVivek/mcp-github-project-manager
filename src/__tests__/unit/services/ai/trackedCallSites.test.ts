import { generateText } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { AITaskProcessor } from "../../../../services/ai/AITaskProcessor";
import { withAIMeta } from "../../../../services/ai/context/response-meta";
import { FeatureAnalysisService } from "../../../../services/feature/FeatureAnalysisService";
import { FeatureExpansionService } from "../../../../services/feature/FeatureExpansionService";
import { TaskLifecycleService } from "../../../../services/feature/TaskLifecycleService";
import { partialFake } from "../../../helpers/aiFakes";
import { fakeModel } from "./context/harness";

vi.mock("ai", () => ({
  generateText: vi.fn(),
  Output: {
    object: ({ schema }: { schema: unknown }) => ({ schema }),
    array: ({ element }: { element: unknown }) => ({ element }),
  },
}));

const mockGenerateText = vi.mocked(generateText);
const usage = { inputTokens: { total: 120 }, outputTokens: { total: 30 } };

const factoryServing = (model: unknown) =>
  partialFake<AIServiceFactory>({
    getModel: vi.fn().mockReturnValue(model),
    getMainModel: vi.fn().mockReturnValue(model),
    getBestAvailableModel: vi.fn().mockReturnValue(model),
  });

/** What the SDK throws for a client error: a retry would only repeat a paid, doomed call. */
const clientError = Object.assign(new Error("401 invalid api key"), {
  statusCode: 401,
  isRetryable: false,
});

describe("remaining generateText call sites go through the tracked path", () => {
  beforeEach(() => vi.clearAllMocks());

  const sites: [string, (factory: AIServiceFactory) => Promise<unknown>, unknown][] = [
    [
      "FeatureAnalysisService",
      (f) =>
        new FeatureAnalysisService(f).analyzeFeatureRequest({
          featureIdea: "Single sign-on",
          description: "Let enterprise users log in with their identity provider",
          requestedBy: "pm",
        }),
      {
        analysis: "ok",
        recommendation: "approve",
        priority: "high",
        complexity: 5,
        estimatedEffort: 10,
        risks: [],
        dependencies: [],
      },
    ],
    [
      "FeatureExpansionService",
      (f) =>
        new FeatureExpansionService(
          f,
          partialFake<ConstructorParameters<typeof FeatureExpansionService>[1] & object>({
            validateTaskDependencies: async (tasks: unknown) => tasks,
          } as never)
        ).expandFeatureToTasks({
          feature: {
            id: "f1",
            title: "SSO",
            description: "Single sign-on for enterprise customers",
            priority: "high",
            userStories: [],
            acceptanceCriteria: [],
            estimatedComplexity: 5,
          } as never,
        }),
      [],
    ],
    [
      "TaskLifecycleService",
      (f) =>
        new TaskLifecycleService(f).getNextTaskActions({
          taskId: "task-1",
          currentPhase: "development",
          phases: {
            planning: { status: "completed", artifacts: [] },
            development: { status: "in_progress", artifacts: [] },
            testing: { status: "not_started", artifacts: [] },
            review: { status: "not_started", artifacts: [] },
            deployment: { status: "not_started", artifacts: [] },
          },
          blockers: [],
          progressPercentage: 40,
          estimatedCompletion: "2024-01-17T12:00:00Z",
        } as never),
      { nextActions: ["a"], recommendations: ["b"] },
    ],
  ];

  it.each(sites)(
    "%s records its usage and turns the SDK's own retries off",
    async (_name, run, output) => {
      mockGenerateText.mockResolvedValue({ output, usage } as never);

      const { meta } = await withAIMeta(() => run(factoryServing(fakeModel)));

      expect(meta.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
      expect(meta.model).toBe("test-model-1");
      expect(mockGenerateText).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
    }
  );

  it.each(sites)(
    "%s makes one attempt on a 4xx and the failure is recorded",
    async (_name, run) => {
      mockGenerateText.mockRejectedValue(clientError);

      await expect(withAIMeta(() => run(factoryServing(fakeModel)))).rejects.toThrow();

      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      expect(mockGenerateText).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
    }
  );
});

describe("AITaskProcessor task generation inputs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("puts teamSkills and targetComplexity in the prompt", async () => {
    mockGenerateText.mockResolvedValue({ output: [], usage } as never);

    await new AITaskProcessor(factoryServing(fakeModel)).generateTasksFromPRD({
      prdContent: "# PRD\nBuild a checkout",
      teamSkills: ["react", "postgres"],
      targetComplexity: 4,
    });

    const { prompt } = mockGenerateText.mock.calls[0][0] as { prompt: string };
    expect(prompt).toMatch(/Team Skills: react, postgres/);
    expect(prompt).toMatch(/exceed complexity 4\/10/);
  });

  it("adds no constraint block when none are given", async () => {
    mockGenerateText.mockResolvedValue({ output: [], usage } as never);

    await new AITaskProcessor(factoryServing(fakeModel)).generateTasksFromPRD({
      prdContent: "# PRD\nBuild a checkout",
    });

    const { prompt } = mockGenerateText.mock.calls[0][0] as { prompt: string };
    expect(prompt).not.toMatch(/TEAM CONSTRAINTS/);
  });
});

describe("AITaskProcessor.researchForPRD", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses the research role, else the prd role, and never the main or best-available model", async () => {
    mockGenerateText.mockResolvedValue({ text: " Competitors: A ", usage } as never);
    const getModel = vi.fn((role: string) => (role === "prd" ? fakeModel : null));
    const getBestAvailableModel = vi.fn().mockReturnValue(fakeModel);
    const processor = new AITaskProcessor(
      partialFake<AIServiceFactory>({ getModel, getBestAvailableModel })
    );

    const notes = await processor.researchForPRD({ projectIdea: "A faster checkout" });

    expect(notes).toBe("Competitors: A");
    expect(getModel.mock.calls.map(([role]) => role)).toEqual(["research", "prd"]);
    expect(getBestAvailableModel).not.toHaveBeenCalled();
  });

  it("returns undefined without calling a model when neither role is configured", async () => {
    const processor = new AITaskProcessor(
      partialFake<AIServiceFactory>({
        getModel: vi.fn().mockReturnValue(null),
        getBestAvailableModel: vi.fn().mockReturnValue(fakeModel),
      })
    );

    expect(await processor.researchForPRD({ projectIdea: "A faster checkout" })).toBeUndefined();
    expect(mockGenerateText).not.toHaveBeenCalled();
  });
});
