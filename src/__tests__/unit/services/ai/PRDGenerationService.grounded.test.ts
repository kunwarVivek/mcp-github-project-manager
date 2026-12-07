import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PRDDocument } from "../../../../domain/ai-types";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { PRD_LABEL } from "../../../../services/ai/context/PRDStore";
import { AIServiceError, currentRecorder } from "../../../../services/ai/context/response-meta";
import { PRDGenerationService } from "../../../../services/PRDGenerationService";
import { type FakePMS, fakeModel, fakePMS, makeIssue } from "./context/harness";

const processor = vi.hoisted(() => ({ generatePRDFromIdea: vi.fn(), enhancePRD: vi.fn() }));

vi.mock("../../../../services/ai/AITaskProcessor", () => ({
  AITaskProcessor: vi.fn().mockImplementation(function () {
    return processor;
  }),
}));

function prd(over: Partial<PRDDocument> = {}): PRDDocument {
  return {
    id: "prd-1",
    title: "Generated",
    version: "1.0.0",
    overview: "Overview",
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
    ...over,
  } as PRDDocument;
}

const params = {
  projectIdea: "A faster checkout",
  projectName: "Checkout",
  author: "vivek",
};

describe("PRDGenerationService — PRD as a GitHub issue", () => {
  let fake: FakePMS;
  let service: PRDGenerationService;

  beforeEach(() => {
    processor.generatePRDFromIdea.mockReset();
    processor.enhancePRD.mockReset();
    fake = fakePMS({ issues: [makeIssue(5, { title: "Existing cart work" })] });
    service = new PRDGenerationService(undefined as unknown as AIServiceFactory, fake.pms);
    processor.generatePRDFromIdea.mockImplementation(async () => {
      currentRecorder()?.recordCall(fakeModel, {
        inputTokens: { total: 400 },
        outputTokens: { total: 90 },
      });
      return prd();
    });
  });

  it("drafts a preview by default: the PRD is generated but no issue is created", async () => {
    const result = await service.draftPRD(params);

    expect(result.mode).toBe("preview");
    expect(result.stored).toBeUndefined();
    expect(fake.issues.createIssue).not.toHaveBeenCalled();
    expect(result.changes.proposed).toEqual([
      expect.objectContaining({ op: "create_issue", target: "prd:new" }),
    ]);
    expect(result.markdown).toContain("# Checkout");
    expect(result.prd.title).toBe("Checkout");
  });

  it("tells the model what already exists so it does not duplicate it", async () => {
    await service.draftPRD(params);

    const sent = processor.generatePRDFromIdea.mock.calls[0][0].projectIdea as string;
    expect(sent).toContain("A faster checkout");
    expect(sent).toContain("EXISTING WORK IN THE REPOSITORY");
    expect(sent).toContain("#5 [active] Existing cart work");
  });

  it("with apply: true stores the PRD as a `prd`-labelled issue and returns its number as the PRD id", async () => {
    const result = await service.draftPRD({ ...params, apply: true });

    expect(fake.issues.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({ title: "PRD: Checkout", labels: [PRD_LABEL] })
    );
    expect(result.mode).toBe("applied");
    expect(result.stored).toMatchObject({ issueNumber: "900" });
    expect(result.changes.applied).toHaveLength(1);
  });

  it("reports a failed store as a failure rather than a stored PRD", async () => {
    fake.issues.createIssue.mockRejectedValue(new Error("403"));

    const result = await service.draftPRD({ ...params, apply: true });

    expect(result.stored).toBeUndefined();
    expect(result.changes.failures).toEqual([{ target: "prd:new", reason: "403" }]);
  });

  it("carries model, usage and grounding in meta", async () => {
    const { meta } = await service.draftPRD(params);

    expect(meta).toMatchObject({
      degraded: false,
      model: "test-model-1",
      usage: { inputTokens: 400, outputTokens: 90 },
    });
    expect(meta.groundedOn.map((s) => s.source)).toContain("backlog");
  });

  it("throws the typed AI error with meta.degraded=true when the provider is not configured", async () => {
    processor.generatePRDFromIdea.mockImplementation(async () => {
      const error = new AIServiceError("AI_UNAVAILABLE", "No AI provider configured");
      currentRecorder()?.recordUnavailable(error);
      throw error;
    });

    const error = (await service
      .draftPRD({ ...params, apply: true })
      .catch((e: unknown) => e)) as AIServiceError;

    expect(error.code).toBe("AI_UNAVAILABLE");
    expect(error.meta.degraded).toBe(true);
    expect(fake.issues.createIssue).not.toHaveBeenCalled();
  });

  it("cannot apply without a ProjectManagementService, before spending a model call", async () => {
    const bare = new PRDGenerationService(undefined as unknown as AIServiceFactory);

    await expect(bare.draftPRD({ ...params, apply: true })).rejects.toThrow(
      /requires a ProjectManagementService/
    );
    expect(processor.generatePRDFromIdea).not.toHaveBeenCalled();
  });

  describe("reviseStoredPRD", () => {
    const stored = makeIssue(42, {
      title: "PRD: Checkout",
      labels: [PRD_LABEL],
      description: "<!-- mcp-gpm:prd id=prd-1 version=1.4.0 -->\n# Checkout\nold",
    });

    beforeEach(() => {
      fake = fakePMS({ issues: [stored] });
      service = new PRDGenerationService(undefined as unknown as AIServiceFactory, fake.pms);
      processor.enhancePRD.mockResolvedValue(prd({ overview: "Better overview" }));
    });

    it("reads the PRD by issue number, bumps its version, and previews without writing", async () => {
      const result = await service.reviseStoredPRD({ prd: "42", enhancementType: "technical" });

      expect(processor.enhancePRD.mock.calls[0][0].currentPRD).toContain("old");
      expect(result.prd.version).toBe("1.4.1");
      expect(result.markdown).toContain("Better overview");
      expect(result.mode).toBe("preview");
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
    });

    it("with apply: true writes the revised markdown back to the same issue", async () => {
      const result = await service.reviseStoredPRD({
        prd: "42",
        enhancementType: "technical",
        apply: true,
      });

      expect(fake.issues.updateIssue).toHaveBeenCalledWith("42", {
        description: expect.stringContaining("Better overview"),
      });
      expect(result.stored?.issueNumber).toBe("42");
    });

    it("rejects a non-canonical reference before any model call", async () => {
      await expect(
        service.reviseStoredPRD({ prd: "issue-42", enhancementType: "technical" })
      ).rejects.toMatchObject({ code: "INVALID_PRD_REFERENCE" });
      expect(processor.enhancePRD).not.toHaveBeenCalled();
    });

    it("refuses to rewrite an issue that is not a PRD", async () => {
      fake = fakePMS({ issues: [makeIssue(7, { labels: ["bug"] })] });
      service = new PRDGenerationService(undefined as unknown as AIServiceFactory, fake.pms);

      await expect(
        service.reviseStoredPRD({ prd: "7", enhancementType: "technical", apply: true })
      ).rejects.toMatchObject({ code: "NOT_A_PRD" });
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
    });
  });
});
