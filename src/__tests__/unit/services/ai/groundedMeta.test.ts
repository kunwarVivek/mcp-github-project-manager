import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { BacklogPrioritizer } from "../../../../services/ai/BacklogPrioritizer";
import { AIContextLoader } from "../../../../services/ai/context/AIContextLoader";
import { DuplicateDetectionService } from "../../../../services/ai/DuplicateDetectionService";
import { IssueEnrichmentAIService } from "../../../../services/ai/IssueEnrichmentAIService";
import { LabelSuggestionService } from "../../../../services/ai/LabelSuggestionService";
import { RoadmapAIService } from "../../../../services/ai/RoadmapAIService";
import { SprintRiskAssessor } from "../../../../services/ai/SprintRiskAssessor";
import { fakeFactory, fakePMS, label, makeIssue, modelResult } from "./context/harness";

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));

const generate = generateText as unknown as Mock;
const asFactory = (f: ReturnType<typeof fakeFactory>) => f as unknown as AIServiceFactory;

const items = [
  { id: "1", title: "Auth", points: 5, priority: "high" as const },
  { id: "2", title: "Login", points: 3, priority: "low" as const },
];

describe("AI results say whether they were degraded", () => {
  beforeEach(() => {
    generate.mockReset();
  });

  describe("BacklogPrioritizer", () => {
    it("is degraded (priority labels stood in for business value) without a model", async () => {
      const result = await new BacklogPrioritizer(asFactory(fakeFactory(null))).prioritize({
        backlogItems: items,
        sprintCapacity: 10,
      });

      expect(result.prioritizedItems).toHaveLength(2);
      expect(result.meta.degraded).toBe(true);
      expect(result.meta.degradedReason).toMatch(/no AI model/);
    });

    it("is degraded when the model call fails mid-way, keeping a usable ranking", async () => {
      generate.mockRejectedValue(new Error("timeout"));

      const result = await new BacklogPrioritizer(asFactory(fakeFactory())).prioritize({
        backlogItems: items,
        sprintCapacity: 10,
      });

      expect(result.prioritizedItems).toHaveLength(2);
      expect(result.meta).toMatchObject({ degraded: true, model: "test-model-1" });
    });

    it("sends the grounding text to the model and reports usage when the model answered", async () => {
      generate.mockResolvedValue(
        modelResult(
          { items: [{ itemId: "1", businessValue: 0.9, reasoning: "r" }], tradeoffs: [] },
          { input: 70, output: 7 }
        )
      );

      const result = await new BacklogPrioritizer(asFactory(fakeFactory())).prioritize({
        backlogItems: items,
        sprintCapacity: 10,
        grounding: 'Current sprint "Sprint 7"',
      });

      expect(generate.mock.calls[0][0].prompt).toContain('Current sprint "Sprint 7"');
      expect(result.meta).toMatchObject({
        degraded: false,
        usage: { inputTokens: 70, outputTokens: 7 },
      });
    });

    it("reports an empty backlog as a non-degraded no-op", async () => {
      const result = await new BacklogPrioritizer(asFactory(fakeFactory(null))).prioritize({
        backlogItems: [],
        sprintCapacity: 10,
      });

      expect(result.meta).toMatchObject({ degraded: false, model: null });
    });
  });

  describe("SprintRiskAssessor", () => {
    it("is degraded when the algorithmic fallback produced the assessment", async () => {
      const result = await new SprintRiskAssessor(asFactory(fakeFactory(null))).assessRisks({
        sprintItems: items,
      });

      expect(result.meta.degraded).toBe(true);
      expect(result.meta.degradedReason).toMatch(/algorithmic/);
    });
  });

  describe("LabelSuggestionService", () => {
    const aiLabels = {
      suggestions: [
        { label: "bug", isExisting: true, confidence: 0.9, rationale: "r", matchedPatterns: [] },
        {
          label: "hallucinated",
          isExisting: true,
          confidence: 0.8,
          rationale: "r",
          matchedPatterns: [],
        },
      ],
      overallConfidence: 0.8,
    };

    it("checks the model's isExisting claim against the real catalog", async () => {
      generate.mockResolvedValue(modelResult(aiLabels));

      const result = await new LabelSuggestionService(asFactory(fakeFactory())).suggestLabels({
        issueTitle: "Crash",
        issueDescription: "d",
        existingLabels: [{ name: "bug" }],
      });

      const all = [...result.high, ...result.medium, ...result.low];
      expect(all.find((s) => s.label === "bug")?.isExisting).toBe(true);
      expect(all.find((s) => s.label === "hallucinated")?.isExisting).toBe(false);
      expect(result.meta.degraded).toBe(false);
    });

    it("loads the repository's label catalog itself when none is supplied", async () => {
      const fake = fakePMS();
      fake.labels.listLabels.mockResolvedValue([label("bug", "Broken things")]);
      generate.mockResolvedValue(modelResult(aiLabels));

      const result = await new LabelSuggestionService(
        asFactory(fakeFactory()),
        undefined,
        new AIContextLoader(fake.pms)
      ).suggestLabels({ issueTitle: "Crash", issueDescription: "d" });

      expect(generate.mock.calls[0][0].prompt).toContain("Broken things");
      expect(result.meta.groundedOn).toEqual([{ source: "labels", items: 1, truncated: false }]);
    });

    it("is degraded when keyword matching replaced the model", async () => {
      const result = await new LabelSuggestionService(asFactory(fakeFactory(null))).suggestLabels({
        issueTitle: "bug crash",
        issueDescription: "d",
        existingLabels: [{ name: "bug" }],
      });

      expect(result.meta.degraded).toBe(true);
    });
  });

  describe("IssueEnrichmentAIService", () => {
    it("grounds an enrichment on the real catalog, sprint and backlog when a loader is configured", async () => {
      const fake = fakePMS({ issues: [makeIssue(8, { title: "Neighbour issue" })] });
      fake.labels.listLabels.mockResolvedValue([label("bug")]);
      generate.mockRejectedValue(new Error("down"));

      const result = await new IssueEnrichmentAIService(
        asFactory(fakeFactory()),
        undefined,
        new AIContextLoader(fake.pms)
      ).enrichIssue({ issueTitle: "Crash", issueDescription: "d" });

      const prompt = generate.mock.calls[0][0].prompt as string;
      expect(prompt).toContain("Neighbour issue");
      expect(prompt).toContain("bug");
      expect(result.meta.degraded).toBe(true); // model failed, structure fallback returned
      expect(result.meta.groundedOn.map((s) => s.source)).toEqual(
        expect.arrayContaining(["labels", "backlog"])
      );
    });

    it("is degraded without a model", async () => {
      const result = await new IssueEnrichmentAIService(asFactory(fakeFactory(null))).enrichIssue({
        issueTitle: "t",
        issueDescription: "d",
      });
      expect(result.meta.degraded).toBe(true);
    });
  });

  describe("RoadmapAIService", () => {
    it("is degraded when phases were split by count instead of planned by a model", async () => {
      const result = await new RoadmapAIService(asFactory(fakeFactory(null))).generateRoadmap({
        requirements: "- Auth\n- Login",
      });

      expect(result.meta.degraded).toBe(true);
      expect(result.phases.length).toBeGreaterThan(0);
    });

    it("passes the business context to the model (it was previously ignored)", async () => {
      generate.mockRejectedValue(new Error("x"));

      await new RoadmapAIService(asFactory(fakeFactory())).generateRoadmap({
        requirements: [{ id: "R1", title: "Auth", priority: "high" }],
        businessContext: "Launch before the January audit",
      });

      expect(generate.mock.calls.at(-1)?.[0].prompt).toContain("Launch before the January audit");
    });
  });

  describe("DuplicateDetectionService", () => {
    it("is degraded when keyword similarity replaced embeddings", async () => {
      const factory = { ...fakeFactory(), getEmbeddingModel: vi.fn().mockReturnValue(null) };
      const existing = {
        id: "a",
        number: 1,
        title: "Login crash on Safari",
        body: "crashes",
        labels: [],
        state: "open" as const,
        createdAt: "2026-01-01",
      };

      const result = await new DuplicateDetectionService(
        undefined,
        undefined,
        asFactory(factory as never)
      ).detectDuplicates({
        issueTitle: "Login crash on Safari",
        issueDescription: "crashes",
        existingIssues: [existing],
      });

      expect(result.meta.degraded).toBe(true);
      expect(result.meta.degradedReason).toMatch(/keyword fallback/);
    });
  });
});
