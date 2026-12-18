import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { AIServiceError } from "../../../../services/ai/context/response-meta";
import {
  IssueEnrichmentService,
  MAX_BULK_ENRICH,
} from "../../../../services/IssueEnrichmentService";
import {
  type FakePMS,
  fakeFactory,
  fakePMS,
  label,
  makeIssue,
  modelResult,
  serveProjectItems,
} from "./context/harness";

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));

const generate = generateText as unknown as Mock;

function suggestion(overrides: Record<string, unknown> = {}) {
  return {
    suggestedLabels: ["bug"],
    suggestedPriority: "high",
    suggestedType: "bug",
    complexity: "moderate",
    estimatedEffort: "2d",
    relatedIssues: [],
    reasoning: "because",
    ...overrides,
  };
}

function service(fake: FakePMS, factory = fakeFactory()) {
  return new IssueEnrichmentService(factory as unknown as AIServiceFactory, fake.pms);
}

describe("IssueEnrichmentService", () => {
  let fake: FakePMS;

  beforeEach(() => {
    generate.mockReset();
    fake = fakePMS({
      issues: [
        makeIssue(1, {
          title: "Crash on save",
          description: "Stack trace attached",
          labels: ["priority:low"],
        }),
        makeIssue(2, { title: "Autosave drops edits" }),
      ],
    });
    fake.labels.listLabels.mockResolvedValue([
      label("bug"),
      label("priority:high"),
      label("priority:low"),
    ]);
  });

  describe("grounding", () => {
    it("puts the issue's real text, the label catalog and the backlog into the prompt", async () => {
      generate.mockResolvedValue(modelResult(suggestion()));

      await service(fake).enrichIssue({ projectId: "P", issueId: "1" });

      const prompt = generate.mock.calls[0][0].prompt as string;
      expect(prompt).toContain("Crash on save");
      expect(prompt).toContain("Stack trace attached");
      expect(prompt).toContain("Existing repository labels");
      expect(prompt).toContain("priority:high");
      expect(prompt).toContain("#2 [open] Autosave drops edits");
    });

    it("reports what grounded the answer, the model and the token usage", async () => {
      generate.mockResolvedValue(modelResult(suggestion(), { input: 321, output: 45 }));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1" });

      expect(result.meta.degraded).toBe(false);
      expect(result.meta.model).toBe("test-model-1");
      expect(result.meta.usage).toEqual({ inputTokens: 321, outputTokens: 45 });
      expect(result.meta.groundedOn.map((s) => s.source)).toEqual(
        expect.arrayContaining(["issues", "backlog", "labels"])
      );
    });

    it("keeps working, and says what it lacked, when the sprint cannot be read", async () => {
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1" });

      expect(result.meta.groundingGaps).toEqual([{ source: "sprint", reason: "no active sprint" }]);
    });
  });

  describe("invented suggestions are never written", () => {
    it("discards labels missing from the catalog, unknown related issues and unknown milestones", async () => {
      fake.milestones.listMilestones.mockResolvedValue([{ title: "v2" }]);
      generate.mockResolvedValue(
        modelResult(
          suggestion({
            suggestedLabels: ["bug", "made-up-label"],
            relatedIssues: ["#2", "#999", "#1"],
            milestone: "v9",
          })
        )
      );

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1" });

      expect(result.suggestedLabels).toEqual(["bug"]);
      expect(result.relatedIssues).toEqual(["#2"]);
      expect(result.milestone).toBeUndefined();
      expect(result.discarded).toEqual({
        labels: ["made-up-label"],
        relatedIssues: ["#999", "#1"],
        milestone: "v9",
      });
    });

    it("drops the priority label when the repository has no such label rather than pretending to add it", async () => {
      fake.labels.listLabels.mockResolvedValue([label("bug")]);
      generate.mockResolvedValue(modelResult(suggestion({ suggestedPriority: "critical" })));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1", apply: true });

      expect(result.discarded.labels).toContain("priority:critical");
      const written = fake.issues.updateIssue.mock.calls[0][1].labels as string[];
      expect(written).not.toContain("priority:critical");
    });
  });

  describe("preview by default", () => {
    it("proposes the label change and writes nothing", async () => {
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1" });

      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(result.changes.mode).toBe("preview");
      expect(result.changes.applied).toEqual([]);
      expect(result.changes.proposed).toHaveLength(1);
      expect(result.changes.proposed[0].patch).toMatchObject({
        added: ["bug", "priority:high"],
        removed: ["priority:low"],
      });
    });

    it("with apply: true writes once, replacing the stale priority label instead of stacking two", async () => {
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1", apply: true });

      expect(fake.issues.updateIssue).toHaveBeenCalledTimes(1);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", {
        labels: expect.arrayContaining(["bug", "priority:high"]),
      });
      const labels = fake.issues.updateIssue.mock.calls[0][1].labels as string[];
      expect(labels).not.toContain("priority:low");
      expect(result.changes.mode).toBe("applied");
      expect(result.changes.applied).toHaveLength(1);
      expect(result.changes.failures).toEqual([]);
    });

    it("proposes nothing when the issue already carries the suggested labels", async () => {
      fake = fakePMS({ issues: [makeIssue(1, { labels: ["bug", "priority:high"] })] });
      fake.labels.listLabels.mockResolvedValue([label("bug"), label("priority:high")]);
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1", apply: true });

      expect(result.changes.proposed).toEqual([]);
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
    });

    it("reports a failed label write as a failure, never as applied", async () => {
      fake.issues.updateIssue.mockRejectedValue(new Error("403 forbidden"));
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssue({ projectId: "P", issueId: "1", apply: true });

      expect(result.changes.applied).toEqual([]);
      expect(result.changes.failures).toEqual([{ target: "issue:1", reason: "403 forbidden" }]);
    });

    it("refuses to apply to an issue that does not exist, before any write", async () => {
      generate.mockResolvedValue(modelResult(suggestion()));

      await expect(
        service(fake).enrichIssue({
          projectId: "P",
          issueId: "404",
          issueTitle: "ghost",
          apply: true,
        })
      ).rejects.toThrow(/not found; enrichment not applied/);
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
    });
  });

  describe("degradation", () => {
    it("throws a typed AI_UNAVAILABLE error with meta.degraded=true when no model is configured", async () => {
      const error = (await service(fake, fakeFactory(null))
        .enrichIssue({ projectId: "P", issueId: "1" })
        .catch((e: unknown) => e)) as AIServiceError;

      expect(error).toBeInstanceOf(AIServiceError);
      expect(error.code).toBe("AI_UNAVAILABLE");
      expect(error.meta.degraded).toBe(true);
      expect(generate).not.toHaveBeenCalled();
    });

    it("throws AI_CALL_FAILED with meta.degraded=true when the model call fails", async () => {
      generate.mockRejectedValue(new Error("rate limited"));

      const error = (await service(fake)
        .enrichIssue({ projectId: "P", issueId: "1" })
        .catch((e: unknown) => e)) as AIServiceError;

      expect(error.code).toBe("AI_CALL_FAILED");
      expect(error.meta).toMatchObject({ degraded: true, model: "test-model-1" });
      expect(error.message).toContain("rate limited");
    });
  });

  describe("enrichIssues (bulk)", () => {
    it("enriches the issue behind each project item and lists items that are not in the project", async () => {
      fake.linking.listProjectItems.mockResolvedValue([
        { id: "PVTI_1", contentId: "I_node_1", title: "Crash on save", contentType: "ISSUE" },
      ]);
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssues({
        projectId: "P",
        issueIds: ["PVTI_1", "PVTI_nope"],
      });

      expect(result.enrichments).toHaveLength(1);
      expect(result.enrichments[0].issueId).toBe("I_node_1");
      expect(result.failures).toEqual([
        { target: "PVTI_nope", reason: "Not an item of this project" },
      ]);
      expect(result.truncated).toBe(false);
    });

    it("enrich_bulk accepts an item id past position 200", async () => {
      const items = Array.from({ length: 230 }, (_, i) => ({
        id: `PVTI_${i + 1}`,
        contentId: `I_node_${i + 1}`,
        contentType: "ISSUE",
      }));
      serveProjectItems(fake, items);
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssues({
        projectId: "P",
        issueIds: ["PVTI_230"],
      });

      expect(result.failures).toEqual([]);
      expect(result.enrichments.map((e) => e.issueId)).toEqual(["I_node_230"]);
    });

    it("applies per issue and reports one failing issue without losing the others", async () => {
      fake.linking.listProjectItems.mockResolvedValue([
        { id: "PVTI_1", contentId: "I_node_1", contentType: "ISSUE" },
        { id: "PVTI_2", contentId: "I_node_2", contentType: "ISSUE" },
      ]);
      generate
        .mockResolvedValueOnce(modelResult(suggestion()))
        .mockRejectedValueOnce(new Error("overloaded"));

      const result = await service(fake).enrichIssues({
        projectId: "P",
        issueIds: ["PVTI_1", "PVTI_2"],
        apply: true,
      });

      expect(result.enrichments.map((e) => e.issueId)).toEqual(["I_node_1"]);
      expect(result.failures).toEqual([
        { target: "PVTI_2", reason: expect.stringContaining("overloaded") },
      ]);
      expect(fake.issues.updateIssue).toHaveBeenCalledTimes(1);
      expect(result.meta.degraded).toBe(true);
    });

    it(`processes at most ${MAX_BULK_ENRICH} issues and says it stopped`, async () => {
      const ids = Array.from({ length: MAX_BULK_ENRICH + 5 }, (_, i) => `PVTI_${i}`);
      fake.linking.listProjectItems.mockResolvedValue(
        ids.map((id, i) => ({ id, contentId: "I_node_1", title: `t${i}`, contentType: "ISSUE" }))
      );
      generate.mockResolvedValue(modelResult(suggestion()));

      const result = await service(fake).enrichIssues({ projectId: "P", issueIds: ids });

      expect(generate).toHaveBeenCalledTimes(MAX_BULK_ENRICH);
      expect(result.truncated).toBe(true);
    });

    it("aggregates token usage across every issue", async () => {
      fake.linking.listProjectItems.mockResolvedValue([
        { id: "PVTI_1", contentId: "I_node_1", contentType: "ISSUE" },
        { id: "PVTI_2", contentId: "I_node_2", contentType: "ISSUE" },
      ]);
      generate.mockResolvedValue(modelResult(suggestion(), { input: 100, output: 10 }));

      const result = await service(fake).enrichIssues({
        projectId: "P",
        issueIds: ["PVTI_1", "PVTI_2"],
      });

      expect(result.meta.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
    });
  });
});
