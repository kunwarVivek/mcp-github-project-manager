import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import type { AIServiceError } from "../../../../services/ai/context/response-meta";
import {
  IssueTriagingService,
  MAX_TRIAGE_BATCH,
  TRIAGED_LABEL,
} from "../../../../services/IssueTriagingService";
import { mapErrorToMCPError } from "../../../../services/utils/ErrorMapper";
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

function triage(
  actions: Array<{ type: string; value: string }> = [{ type: "label", value: "bug" }]
) {
  return {
    classification: { category: "bug", priority: "high", actionable: true },
    actions: actions.map((a) => ({ ...a, description: `${a.type} it` })),
    reasoning: "reproducible crash",
  };
}

const params = (over: Record<string, unknown> = {}) => ({
  projectId: "P",
  issueId: "I_node_1",
  issueNumber: 1,
  issueTitle: "Crash",
  ...over,
});

describe("IssueTriagingService", () => {
  let fake: FakePMS;
  const make = (factory = fakeFactory()) =>
    new IssueTriagingService(factory as unknown as AIServiceFactory, fake.pms);

  beforeEach(() => {
    generate.mockReset();
    fake = fakePMS({ issues: [makeIssue(1, { title: "Crash on save", labels: ["needs-info"] })] });
    fake.labels.listLabels.mockResolvedValue([
      label("bug"),
      label("needs-info"),
      label(TRIAGED_LABEL),
    ]);
  });

  describe("triageIssue", () => {
    it("grounds the prompt on the real label catalog and the issue's own record", async () => {
      generate.mockResolvedValue(modelResult(triage()));

      await make().triageIssue(params());

      const prompt = generate.mock.calls[0][0].prompt as string;
      expect(prompt).toContain("Existing repository labels");
      expect(prompt).toContain("needs-info");
      expect(prompt).toContain("Crash on save");
    });

    it("is read-only by default: no issue update, no comment, but the proposed writes are listed", async () => {
      generate.mockResolvedValue(
        modelResult(
          triage([
            { type: "label", value: "bug" },
            { type: "assignee", value: "octocat" },
          ])
        )
      );

      const result = await make().triageIssue(params());

      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(fake.issues.createIssueComment).not.toHaveBeenCalled();
      expect(result.changes.mode).toBe("preview");
      expect(result.changes.proposed.map((c) => c.op)).toEqual(["update_issue", "add_comment"]);
      expect(result.changes.proposed[0].patch).toMatchObject({
        labels: ["needs-info", "bug", TRIAGED_LABEL],
        assignees: ["octocat"],
      });
      expect(result.actions.every((a) => !a.applied)).toBe(true);
    });

    it("triageIssue apply:true does not call updateIssue when getIssue rejects", async () => {
      fake.issues.getIssue.mockRejectedValue(new Error("GitHub 502"));
      generate.mockResolvedValue(modelResult(triage([{ type: "label", value: "bug" }])));

      await expect(make().triageIssue(params({ apply: true }))).rejects.toThrow(/not found/i);

      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(fake.issues.createIssueComment).not.toHaveBeenCalled();
    });

    it("with apply: true performs one merged update plus the audit comment, keeping existing labels", async () => {
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageIssue(params({ apply: true }));

      expect(fake.issues.updateIssue).toHaveBeenCalledTimes(1);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", {
        labels: ["needs-info", "bug", TRIAGED_LABEL],
        assignees: [],
      });
      expect(fake.issues.createIssueComment).toHaveBeenCalledWith(
        expect.objectContaining({
          issueNumber: 1,
          body: expect.stringContaining("<!-- auto-triage -->"),
        })
      );
      expect(result.actions.every((a) => a.applied)).toBe(true);
      expect(result.changes.failures).toEqual([]);
    });

    it("discards a label action for a label that does not exist instead of letting the write silently drop it", async () => {
      generate.mockResolvedValue(
        modelResult(
          triage([
            { type: "label", value: "invented" },
            { type: "priority", value: "p0" },
          ])
        )
      );

      const result = await make().triageIssue(params({ apply: true }));

      expect(result.actions).toEqual([]);
      expect(result.discardedActions).toEqual([
        expect.objectContaining({
          type: "label",
          value: "invented",
          reason: expect.stringContaining("does not exist"),
        }),
        expect.objectContaining({
          type: "priority",
          reason: expect.stringContaining("unsupported"),
        }),
      ]);
      const written = fake.issues.updateIssue.mock.calls[0][1].labels as string[];
      expect(written).not.toContain("invented");
    });

    it("writes a status action as GitHub's open/closed state and discards any other value", async () => {
      generate.mockResolvedValue(
        modelResult(
          triage([
            { type: "status", value: " Closed " },
            { type: "status", value: "active" },
          ])
        )
      );

      const result = await make().triageIssue(params({ apply: true }));

      expect(result.actions).toEqual([
        expect.objectContaining({ type: "status", value: "closed" }),
      ]);
      expect(result.discardedActions).toEqual([
        expect.objectContaining({ type: "status", value: "active" }),
      ]);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith(
        "I_node_1",
        expect.objectContaining({ status: "closed" })
      );
    });

    it("does not claim success or post the audit comment when the update failed", async () => {
      fake.issues.updateIssue.mockRejectedValue(new Error("422 validation failed"));
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageIssue(params({ apply: true }));

      expect(result.actions.every((a) => !a.applied)).toBe(true);
      expect(fake.issues.createIssueComment).not.toHaveBeenCalled();
      expect(result.changes.failures).toEqual([
        { target: "issue:1", reason: "422 validation failed" },
      ]);
      expect(result.changes.applied).toEqual([]);
    });

    it("types a missing model as AI_UNAVAILABLE with meta.degraded=true and writes nothing", async () => {
      const error = (await make(fakeFactory(null))
        .triageIssue(params({ apply: true }))
        .catch((e: unknown) => e)) as AIServiceError;

      expect(error.code).toBe("AI_UNAVAILABLE");
      expect(error.meta.degraded).toBe(true);
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
    });

    it("reports model, usage and grounding in meta", async () => {
      generate.mockResolvedValue(modelResult(triage(), { input: 500, output: 60 }));

      const { meta } = await make().triageIssue(params());

      expect(meta).toMatchObject({
        degraded: false,
        model: "test-model-1",
        usage: { inputTokens: 500, outputTokens: 60 },
      });
      expect(meta.groundedOn.map((s) => s.source)).toEqual(
        expect.arrayContaining(["labels", "backlog"])
      );
    });
  });

  describe("triageAllIssues", () => {
    const projectOf = (issues: ReturnType<typeof makeIssue>[]) => {
      fake = fakePMS({ issues });
      fake.labels.listLabels.mockResolvedValue([label("bug"), label(TRIAGED_LABEL)]);
      fake.linking.listProjectItems.mockResolvedValue(
        issues.map((i) => ({ id: `PVTI_${i.number}`, contentId: i.id }))
      );
    };

    it("triage_all reaches an untriaged issue whose project item is past position 200", async () => {
      const issues = Array.from({ length: 230 }, (_, i) =>
        makeIssue(i + 1, { labels: i === 229 ? [] : [TRIAGED_LABEL] })
      );
      fake = fakePMS({ issues });
      fake.labels.listLabels.mockResolvedValue([label("bug"), label(TRIAGED_LABEL)]);
      serveProjectItems(
        fake,
        issues.map((i) => ({ id: `PVTI_${i.number}`, contentId: i.id }))
      );
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P", onlyUntriaged: true });

      expect(result.results.map((r) => r.issueId)).toEqual(["I_node_230"]);
    });

    it("previews by default: nothing is labelled `triaged` or commented", async () => {
      projectOf([makeIssue(1), makeIssue(2)]);
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P" });

      expect(result).toMatchObject({ mode: "preview", triaged: 2, remaining: 0, failures: [] });
      expect(fake.issues.updateIssue).not.toHaveBeenCalled();
      expect(fake.issues.createIssueComment).not.toHaveBeenCalled();
    });

    it("scopes to the project's issues and, with onlyUntriaged, skips already triaged ones", async () => {
      projectOf([makeIssue(1, { labels: [TRIAGED_LABEL] }), makeIssue(2)]);
      fake.issues.listIssues.mockResolvedValue([
        makeIssue(1, { labels: [TRIAGED_LABEL] }),
        makeIssue(2),
        makeIssue(3), // open in the repo but not an item of project P
      ]);
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P", onlyUntriaged: true });

      expect(result.results.map((r) => r.issueId)).toEqual(["I_node_2"]);
    });

    it("apply: true writes per issue and creates the `triaged` label first when it is missing", async () => {
      projectOf([makeIssue(1)]);
      fake.labels.listLabels.mockResolvedValue([label("bug")]);
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P", apply: true });

      expect(fake.labels.createLabel).toHaveBeenCalledWith(
        expect.objectContaining({ name: TRIAGED_LABEL })
      );
      expect(result.createdLabels).toEqual([TRIAGED_LABEL]);
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", {
        labels: ["bug", TRIAGED_LABEL],
        assignees: [],
      });
    });

    it("does not fail the batch when the `triaged` label turns out to exist (a catalog page that missed it, or a racing writer)", async () => {
      projectOf([makeIssue(1)]);
      fake.labels.listLabels.mockResolvedValue([label("bug")]);
      fake.labels.createLabel.mockRejectedValue(
        mapErrorToMCPError(
          new GitHubApiError(
            "Already exists: GitHub reports Label name already exists - name: already_exists",
            422,
            "ALREADY_EXISTS",
            MCPErrorCode.ALREADY_EXISTS
          )
        )
      );
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P", apply: true });

      expect(result).toMatchObject({
        mode: "applied",
        triaged: 1,
        failures: [],
        createdLabels: [],
      });
      expect(fake.issues.updateIssue).toHaveBeenCalledWith("I_node_1", {
        labels: ["bug", TRIAGED_LABEL],
        assignees: [],
      });
    });

    it("matches an existing `triaged` label in any case instead of creating it again", async () => {
      projectOf([makeIssue(1)]);
      fake.labels.listLabels.mockResolvedValue([label("bug"), label("Triaged")]);
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P", apply: true });

      expect(fake.labels.createLabel).not.toHaveBeenCalled();
      expect(result.createdLabels).toEqual([]);
    });

    it(`caps a batch at ${MAX_TRIAGE_BATCH} issues and reports how many remain`, async () => {
      projectOf(Array.from({ length: MAX_TRIAGE_BATCH + 7 }, (_, i) => makeIssue(i + 1)));
      generate.mockResolvedValue(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P" });

      expect(result.triaged).toBe(MAX_TRIAGE_BATCH);
      expect(result.remaining).toBe(7);
      expect(fake.labels.listLabels).toHaveBeenCalledTimes(1); // catalog shared by the batch
    });

    it("returns a per-issue failure instead of swallowing it, and keeps going", async () => {
      projectOf([makeIssue(1), makeIssue(2)]);
      generate
        .mockRejectedValueOnce(new Error("overloaded"))
        .mockResolvedValueOnce(modelResult(triage()));

      const result = await make().triageAllIssues({ projectId: "P" });

      expect(result.triaged).toBe(1);
      expect(result.failures).toEqual([
        { target: "issue:1", reason: expect.stringContaining("overloaded") },
      ]);
      expect(result.meta.degraded).toBe(true);
    });

    it("sums token usage over the batch", async () => {
      projectOf([makeIssue(1), makeIssue(2), makeIssue(3)]);
      generate.mockResolvedValue(modelResult(triage(), { input: 100, output: 10 }));

      const { meta } = await make().triageAllIssues({ projectId: "P" });

      expect(meta.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
    });
  });
});
