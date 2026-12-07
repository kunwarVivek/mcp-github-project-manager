import { describe, expect, it, vi } from "vitest";
import { PRD_LABEL, PRDStore } from "../../../../../services/ai/context/PRDStore";
import { AIServiceError, currentRecorder } from "../../../../../services/ai/context/response-meta";
import { StoredPRDTaskService } from "../../../../../services/ai/context/StoredPRDTaskService";
import type { TaskGenerationService } from "../../../../../services/TaskGenerationService";
import { mapErrorToMCPError } from "../../../../../services/utils/ErrorMapper";
import { partialFake } from "../../../../helpers/aiFakes";
import { fakeModel, fakePMS, makeIssue } from "./harness";

function setup(generate: ReturnType<typeof vi.fn>) {
  const fake = fakePMS({
    issues: [makeIssue(42, { labels: [PRD_LABEL], description: "# The PRD" })],
  });
  const tasks = partialFake<TaskGenerationService>({
    generateTasksFromPRD: generate as unknown as TaskGenerationService["generateTasksFromPRD"],
  });
  return new StoredPRDTaskService(new PRDStore(fake.pms), tasks);
}

describe("StoredPRDTaskService", () => {
  it("generates tasks from the PRD issue body, referenced by number", async () => {
    const generate = vi.fn(async () => {
      currentRecorder()?.recordCall(fakeModel, {
        inputTokens: { total: 11 },
        outputTokens: { total: 2 },
      });
      return [{ id: "t1" }];
    });

    const result = await setup(generate).generateTasks({ prd: "42", maxTasks: 5 });

    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ prd: "# The PRD", maxTasks: 5 })
    );
    expect(result.source.issueNumber).toBe("42");
    expect(result.tasks).toEqual([{ id: "t1" }]);
    expect(result.meta.usage).toEqual({ inputTokens: 11, outputTokens: 2 });
  });

  it("does not call the model for an invalid reference", async () => {
    const generate = vi.fn();

    await expect(setup(generate).generateTasks({ prd: "prd-42" })).rejects.toMatchObject({
      code: "INVALID_PRD_REFERENCE",
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps the AI_UNAVAILABLE type even though task generation wraps every error with safeCall", async () => {
    const generate = vi.fn(async () => {
      const error = new AIServiceError("AI_UNAVAILABLE", "No AI provider configured");
      currentRecorder()?.recordUnavailable(error);
      throw mapErrorToMCPError(error);
    });

    const error = (await setup(generate)
      .generateTasks({ prd: "42" })
      .catch((e: unknown) => e)) as AIServiceError;

    expect(error).toBeInstanceOf(AIServiceError);
    expect(error.code).toBe("AI_UNAVAILABLE");
    expect(error.meta.degraded).toBe(true);
  });
});
