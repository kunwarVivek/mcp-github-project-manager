import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { z } from "zod";
import { type ActionOutcome, actionOutcomeSchema } from "../../../../../../domain/contract";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAiAnalyze } from "../../../../../../infrastructure/tools/compound/tools/ai_analyze/executor";
import { aiAnalyzeTool } from "../../../../../../infrastructure/tools/compound/tools/ai_analyze/schema";
import { AIServiceFactory } from "../../../../../../services/ai/AIServiceFactory";
import type { AIResponseMeta } from "../../../../../../services/ai/context/response-meta";
import {
  type FakePMS,
  fakeFactory,
  fakeModel,
  fakePMS,
  label,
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

const outcomeSchema = actionOutcomeSchema(z.unknown());

/** The slice of a writer's `data` these tests read. */
interface WriterData {
  changes: { mode: string; proposed: unknown[] };
  meta: AIResponseMeta;
  enrichments: unknown[];
}

/** Run an action the way the dispatcher does: parse the call with the tool's schema first. */
const call = (input: Record<string, unknown>) =>
  executeAiAnalyze(aiAnalyzeTool.schema.parse(input)) as Promise<ActionOutcome<WriterData>>;

function useProvider(configured: boolean) {
  const factory = {
    ...fakeFactory(configured ? fakeModel : null),
    getEmbeddingModel: vi.fn().mockReturnValue(null),
  };
  vi.spyOn(AIServiceFactory, "getInstance").mockReturnValue(factory as unknown as AIServiceFactory);
}

const suggestion = {
  suggestedLabels: ["bug"],
  suggestedPriority: "high",
  suggestedType: "bug",
  complexity: "moderate",
  estimatedEffort: "2d",
  relatedIssues: [],
  reasoning: "because",
};

describe("ai_analyze", () => {
  let fake: FakePMS;

  beforeEach(() => {
    generate.mockReset();
    fake = fakePMS({
      issues: [makeIssue(1, { title: "Crash on save", labels: ["priority:low"] })],
    });
    fake.labels.listLabels.mockResolvedValue([
      label("bug"),
      label("priority:high"),
      label("priority:low"),
    ]);
    fake.linking.listProjectItems.mockResolvedValue([
      { id: "PVTI_1", contentId: "I_node_1", title: "Crash on save", contentType: "ISSUE" },
    ]);
    state.pms = fake.pms;
    useProvider(true);
  });

  describe("without an AI provider", () => {
    const writers = [
      { action: "enrich_issue", projectId: "P", issueId: "1" },
      { action: "enrich_bulk", projectId: "P", issueIds: ["PVTI_1"] },
      { action: "triage_issue", projectId: "P", issueId: "1", issueNumber: 1, issueTitle: "Crash" },
      { action: "triage_all", projectId: "P" },
    ];

    it.each(writers)(
      "$action fails with AI_UNAVAILABLE before reading anything from GitHub",
      async (args) => {
        useProvider(false);

        const outcome = await call(args);

        expect(outcomeSchema.safeParse(outcome).success).toBe(true);
        expect(outcome).toMatchObject({
          ok: false,
          code: "AI_UNAVAILABLE",
          data: { meta: { degraded: true, model: null } },
        });
        expect(outcome.failures?.[0]?.reason).toMatch(/not available/i);
        expect(fake.issues.getIssue).not.toHaveBeenCalled();
        expect(fake.issues.listIssues).not.toHaveBeenCalled();
        expect(fake.linking.listProjectItems).not.toHaveBeenCalled();
      }
    );

    it("still answers a read that has a heuristic fallback, flagged as degraded", async () => {
      useProvider(false);

      const result = (await executeAiAnalyze(
        aiAnalyzeTool.schema.parse({
          action: "suggest_labels",
          issueTitle: "Crash when saving the document",
          existingLabels: [{ name: "bug", description: "something crashes" }],
        })
      )) as { meta: AIResponseMeta; high: unknown[]; medium: unknown[]; low: unknown[] };

      expect(result.meta).toMatchObject({ degraded: true, model: null });
      expect(
        Array.isArray(result.high) && Array.isArray(result.medium) && Array.isArray(result.low)
      ).toBe(true);
    });
  });

  describe("read actions are grounded on the repository, not on what the caller pastes", () => {
    type Grounded = {
      meta: AIResponseMeta;
      highConfidence?: Array<{ issueNumber: number }>;
      mediumConfidence?: Array<{ issueNumber: number }>;
      lowConfidence?: Array<{ issueNumber: number }>;
    };
    const run = (input: Record<string, unknown>) =>
      executeAiAnalyze(aiAnalyzeTool.schema.parse(input)) as Promise<Grounded>;

    it("detect_duplicates without existingIssues compares against the repository's issues", async () => {
      useProvider(false);

      const outcome = await run({
        action: "detect_duplicates",
        issueTitle: "Crash on save",
        issueDescription: "Crash on save",
      });

      expect(fake.issues.listIssuesPage).toHaveBeenCalledWith(
        expect.objectContaining({ status: "all", limit: 200 })
      );
      const found = [
        ...(outcome.highConfidence ?? []),
        ...(outcome.mediumConfidence ?? []),
        ...(outcome.lowConfidence ?? []),
      ];
      expect(found.map((c) => c.issueNumber)).toContain(1);
      expect(outcome.meta.groundedOn).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: "issues", items: 1 })])
      );
    });

    it("find_related without repositoryIssues reads them from the repository", async () => {
      useProvider(false);

      const outcome = await run({
        action: "find_related",
        issueId: "999",
        issueTitle: "Crash on save of large documents",
      });

      expect(fake.issues.listIssuesPage).toHaveBeenCalledTimes(1);
      expect(outcome.meta.groundedOn).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: "issues" })])
      );
    });

    it("does not read the repository when the caller passes its own candidates", async () => {
      useProvider(false);

      await run({
        action: "detect_duplicates",
        issueTitle: "Crash on save",
        existingIssues: [{ id: "x", number: 5, title: "Crash on save", body: "", state: "open" }],
      });

      expect(fake.issues.listIssuesPage).not.toHaveBeenCalled();
    });

    it("suggest_labels without existingLabels grounds on the repository's label catalog", async () => {
      useProvider(false);

      const outcome = await run({ action: "suggest_labels", issueTitle: "Crash when saving" });

      expect(fake.labels.listLabels).toHaveBeenCalled();
      expect(outcome.meta.groundedOn).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: "labels" })])
      );
    });

    it("caps caller-supplied candidate arrays so one call cannot embed an unbounded list", () => {
      const issue = { id: "x", number: 1, title: "t", body: "", state: "open" };
      const tooMany = Array.from({ length: 201 }, () => issue);

      expect(
        aiAnalyzeTool.schema.safeParse({
          action: "detect_duplicates",
          issueTitle: "t",
          existingIssues: tooMany,
        }).success
      ).toBe(false);
      expect(
        aiAnalyzeTool.schema.safeParse({
          action: "find_related",
          issueId: "1",
          issueTitle: "t",
          repositoryIssues: tooMany.map((i) => ({ ...i, labels: [] })),
        }).success
      ).toBe(false);
    });
  });

  describe("enrich_issue writes only when told to", () => {
    it("previews first, then the recommended apply call writes the labels", async () => {
      generate.mockResolvedValue(modelResult(suggestion));

      const preview = await call({ action: "enrich_issue", projectId: "P", issueId: "1" });

      expect(preview.ok).toBe(true);
      expect(preview.data?.changes).toMatchObject({ mode: "preview" });
      expect(preview.data?.changes.proposed).toHaveLength(1);
      expect(preview.data?.meta).toMatchObject({ degraded: false, model: "test-model-1" });
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();

      const [apply] = preview.nextActions;
      expect(apply).toMatchObject({ tool: "ai_analyze", effect: "write" });
      expect(aiAnalyzeTool.schema.safeParse(apply.args).success).toBe(true);

      const applied = await call(apply.args);

      expect(applied.ok).toBe(true);
      expect(applied.data?.changes).toMatchObject({ mode: "applied" });
      expect(fake.issues.updateIssue).toHaveBeenCalledTimes(1);
      expect(fake.issues.updateIssue.mock.calls[0][1].labels).toContain("bug");
      expect(applied.nextActions).toEqual([]);
    });

    it("reports a failed write as ok:false WRITE_FAILED naming the issue, never as a success", async () => {
      generate.mockResolvedValue(modelResult(suggestion));
      fake.issues.updateIssue.mockRejectedValue(new Error("403 forbidden"));

      const outcome = await call({
        action: "enrich_issue",
        projectId: "P",
        issueId: "1",
        apply: true,
      });

      expect(outcome).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        failures: [{ target: "issue:1", reason: "403 forbidden" }],
      });
    });
  });

  it("enrich_bulk reports the item it could not enrich and still returns the others (PARTIAL_FAILURE)", async () => {
    generate.mockResolvedValue(modelResult(suggestion));

    const outcome = await call({
      action: "enrich_bulk",
      projectId: "P",
      issueIds: ["PVTI_1", "PVTI_404"],
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("PARTIAL_FAILURE");
    expect(outcome.failures).toEqual([
      { target: "PVTI_404", reason: "Not an item of this project" },
    ]);
    expect(outcome.data?.enrichments).toHaveLength(1);
    expect(fake.issues.updateIssue).not.toHaveBeenCalled();
  });

  describe("the input guard", () => {
    it("names the missing required parameter of the action", () => {
      expect(explainInvalidCall(aiAnalyzeTool, { action: "detect_duplicates" })).toMatch(
        /Missing required parameter 'issueTitle'/
      );
    });

    it("rejects a parameter the action does not take and lists the valid ones", () => {
      const message = explainInvalidCall(aiAnalyzeTool, {
        action: "enrich_issue",
        projectId: "P",
        issueId: "1",
        autoApply: true,
      });

      expect(message).toMatch(/Unknown parameter 'autoApply'/);
      expect(message).toMatch(/apply/);
    });

    it("refuses a bulk call larger than one batch instead of silently skipping the rest", () => {
      const issueIds = Array.from({ length: 26 }, (_, i) => `PVTI_${i}`);

      expect(
        explainInvalidCall(aiAnalyzeTool, { action: "enrich_bulk", projectId: "P", issueIds })
      ).toMatch(/issueIds/);
    });
  });
});
