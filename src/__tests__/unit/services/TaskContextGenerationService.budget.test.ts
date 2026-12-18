import { generateText } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AITask,
  type EnhancedTaskGenerationConfig,
  type TaskComplexity,
  TaskPriority,
  TaskStatus,
} from "../../../domain/ai-types";
import { NoopLogger } from "../../../infrastructure/logger";
import { traceContext } from "../../../infrastructure/observability/CorrelationContext";
import { AIResponseCache } from "../../../services/ai/AIResponseCache";
import type { AIServiceFactory } from "../../../services/ai/AIServiceFactory";
import { withAIMeta } from "../../../services/ai/context/response-meta";
import {
  CONTEXT_GENERATION_CONFIGS,
  ImplementationGuidanceSchema,
} from "../../../services/ai/prompts/ContextGenerationPrompts";
import { TokenBudgetManager } from "../../../services/ai/TokenBudgetManager";
import { TaskContextGenerationService } from "../../../services/TaskContextGenerationService";

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
  Output: {
    object: ({ schema }: { schema: unknown }) => ({ schema }),
    array: ({ element }: { element: unknown }) => ({ element }),
  },
}));

const task: AITask = {
  id: "task-1",
  title: "Implement user authentication",
  description: "Create secure login and registration functionality",
  status: TaskStatus.PENDING,
  priority: TaskPriority.HIGH,
  complexity: 7 as TaskComplexity,
  estimatedHours: 16,
  actualHours: 0,
  aiGenerated: true,
  subtasks: [],
  dependencies: [],
  acceptanceCriteria: [],
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  tags: [],
};

const config: EnhancedTaskGenerationConfig = {
  enableEnhancedGeneration: true,
  createTraceabilityMatrix: false,
  generateUseCases: false,
  createLifecycleTracking: false,
  contextLevel: "standard",
  includeBusinessContext: false,
  includeTechnicalContext: false,
  includeImplementationGuidance: true,
  enforceTraceability: false,
  requireBusinessJustification: false,
  trackRequirementCoverage: false,
};

const guidanceObject = {
  recommendedApproach: "Use bcrypt with a session store",
  implementationSteps: [
    {
      step: 1,
      title: "Hash",
      description: "Hash passwords",
      estimatedTime: "1h",
      dependencies: [],
    },
  ],
  technicalConsiderations: [],
  bestPractices: [],
  commonPitfalls: [],
  testingStrategy: { approach: "Unit tests", testTypes: [], coverage: "80%", tools: [] },
  qualityAssurance: [],
  performanceOptimization: [],
};

const factory = {
  getBestAvailableModel: () => ({ provider: "fake", modelId: "m1" }),
  getModel: () => ({ provider: "fake", modelId: "m1" }),
} as unknown as AIServiceFactory;

function inSession<T>(fn: () => Promise<T>): Promise<T> {
  return traceContext.run({ correlationId: "session-1", startTime: 0, operation: "test" }, fn);
}

describe("TaskContextGenerationService token budget", () => {
  beforeEach(() => {
    vi.mocked(generateText).mockReset();
    vi.mocked(generateText).mockImplementation((async (opts: { output: { schema: unknown } }) => {
      if (opts.output.schema === ImplementationGuidanceSchema) {
        return {
          output: structuredClone(guidanceObject),
          usage: { inputTokens: { total: 20 }, outputTokens: { total: 30 } },
        };
      }
      throw new Error("unavailable");
    }) as unknown as typeof generateText);
  });

  it("commits provider-reported usage to the correlation-id session", async () => {
    const budget = new TokenBudgetManager(1_000_000);
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      budget
    );

    await inSession(() => service.generateTaskContext(task, "prd", config));

    expect(budget.getStatus("session-1")).toMatchObject({ used: 50, reserved: 0 });
  });

  it("skips AI generation and returns the fallback context when the budget is exhausted", async () => {
    const budget = new TokenBudgetManager(1);
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      budget
    );

    const result = await inSession(() => service.generateTaskContext(task, "prd", config));

    expect(result.context.implementationGuidance).toBeUndefined();
    expect(vi.mocked(generateText)).not.toHaveBeenCalledWith(
      expect.objectContaining({ output: { schema: ImplementationGuidanceSchema } })
    );
  });

  it("reports meta.degraded when the budget skipped an AI generation", async () => {
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      new TokenBudgetManager(1)
    );

    const { meta } = await withAIMeta(() =>
      inSession(() => service.generateTaskContext(task, "prd", config))
    );

    expect(meta.degraded).toBe(true);
    expect(meta.degradedReason).toMatch(/token budget exhausted/i);
  });

  it("consumes no budget on a cache hit", async () => {
    const budget = new TokenBudgetManager(1_000_000);
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      budget
    );

    await inSession(() => service.generateTaskContext(task, "prd", config));
    const afterFirst = budget.getStatus("session-1");
    const second = await inSession(() => service.generateTaskContext(task, "prd", config));

    expect(second.metrics.cacheHit).toBe(true);
    expect(budget.getStatus("session-1")).toEqual(afterFirst);
  });

  it("stops every AI call at an exhausted budget, including the contextual-reference generator", async () => {
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      new TokenBudgetManager(1)
    );

    const result = await inSession(() => service.generateTaskContext(task, "prd", config));

    expect(vi.mocked(generateText)).not.toHaveBeenCalled();
    expect(result.context.contextualReferences).toBeDefined(); // the non-AI fallback still fills it
  });

  it("meters the contextual-reference call against the session and serves a repeat from the cache", async () => {
    const referencesSchema = CONTEXT_GENERATION_CONFIGS.contextualReferences.schema;
    vi.mocked(generateText).mockImplementation((async (opts: { output: { schema: unknown } }) => {
      if (opts.output.schema === referencesSchema) {
        return {
          output: {
            prdSections: [],
            relatedFeatures: [],
            technicalSpecs: [],
            codeExamples: [],
            externalReferences: [],
          },
          usage: { inputTokens: { total: 7 }, outputTokens: { total: 3 } },
        };
      }
      throw new Error("unavailable");
    }) as unknown as typeof generateText);
    const budget = new TokenBudgetManager(1_000_000);
    const service = new TaskContextGenerationService(
      factory,
      new NoopLogger(),
      new AIResponseCache(),
      budget
    );

    await inSession(() => service.generateTaskContext(task, "prd", config));
    expect(budget.getStatus("session-1")).toMatchObject({ used: 10, reserved: 0 });

    const referenceCalls = () =>
      vi
        .mocked(generateText)
        .mock.calls.filter(
          ([o]) => (o as { output?: { schema?: unknown } }).output?.schema === referencesSchema
        ).length;
    expect(referenceCalls()).toBe(1);

    await inSession(() => service.generateTaskContext(task, "prd", config));
    expect(referenceCalls()).toBe(1);
    expect(budget.getStatus("session-1")).toMatchObject({ used: 10 });
  });
});
