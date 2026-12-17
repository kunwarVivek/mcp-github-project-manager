import { describe, expect, it } from "vitest";
import type { PRDDocument } from "../../../../../domain/ai-types";
import { GitHubApiError } from "../../../../../domain/errors";
import { MCPErrorCode } from "../../../../../domain/mcp-types";
import {
  MAX_PRD_BODY_CHARS,
  PRD_LABEL,
  PRDStore,
  PRDStoreError,
  prdToMarkdown,
} from "../../../../../services/ai/context/PRDStore";
import { mapErrorToMCPError } from "../../../../../services/utils/ErrorMapper";
import { fakePMS, label, makeIssue } from "./harness";

function samplePRD(): PRDDocument {
  return {
    id: "prd-1",
    title: "Checkout revamp",
    version: "1.2.0",
    overview: "Make checkout faster",
    objectives: ["Cut drop-off by 20%"],
    scope: {
      inScope: ["Cart"],
      outOfScope: ["Returns"],
      assumptions: ["Stripe stays"],
      constraints: ["PCI"],
    },
    targetUsers: [],
    userJourney: "Browse, pay, done",
    features: [
      {
        id: "f1",
        title: "One-click pay",
        description: "Saved cards",
        priority: "high",
        userStories: ["As a buyer I pay in one click"],
        acceptanceCriteria: ["Card is tokenised", "Receipt emailed"],
        estimatedComplexity: "medium",
        dependencies: [],
      },
    ],
    technicalRequirements: [],
    timeline: "Q1",
    milestones: ["Beta"],
    successMetrics: ["Conversion"],
    aiGenerated: true,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    author: "vivek",
    stakeholders: [],
    tags: [],
  } as unknown as PRDDocument;
}

describe("PRD-as-issue store", () => {
  it("creates the PRD as an issue labelled `prd`, creating the label first because writes drop unknown labels", async () => {
    const fake = fakePMS();
    const store = new PRDStore(fake.pms);

    const stored = await store.create({ title: "Checkout revamp", markdown: "# body" });

    expect(fake.labels.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: PRD_LABEL })
    );
    expect(fake.labels.createLabel.mock.invocationCallOrder[0]).toBeLessThan(
      fake.issues.createIssue.mock.invocationCallOrder[0]
    );
    expect(fake.issues.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "PRD: Checkout revamp",
        description: "# body",
        labels: [PRD_LABEL],
      })
    );
    expect(stored.issueNumber).toBe("900");
  });

  it("does not recreate an existing `prd` label, and checks only once per store", async () => {
    const fake = fakePMS();
    fake.labels.listLabels.mockResolvedValue([label(PRD_LABEL)]);
    const store = new PRDStore(fake.pms);

    await store.create({ title: "A", markdown: "x" });
    await store.create({ title: "B", markdown: "y" });

    expect(fake.labels.createLabel).not.toHaveBeenCalled();
    expect(fake.labels.listLabels).toHaveBeenCalledTimes(1);
  });

  it("still creates the PRD when the `prd` label exists but the listing page missed it", async () => {
    const fake = fakePMS();
    fake.labels.listLabels.mockResolvedValue([]);
    fake.labels.createLabel.mockRejectedValue(
      mapErrorToMCPError(
        new GitHubApiError("Already exists", 422, "ALREADY_EXISTS", MCPErrorCode.ALREADY_EXISTS)
      )
    );

    await new PRDStore(fake.pms).create({ title: "A", markdown: "x" });

    expect(fake.issues.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({ labels: [PRD_LABEL] })
    );
  });

  it("reads a PRD back by issue number", async () => {
    const fake = fakePMS({
      issues: [makeIssue(42, { title: "PRD: X", description: "# X", labels: [PRD_LABEL] })],
    });

    const prd = await new PRDStore(fake.pms).read("42");

    expect(prd).toMatchObject({ issueNumber: "42", markdown: "# X", state: "open" });
  });

  it.each(["issue-42", "#42", "42a", "0", "", "4.2"])(
    "rejects the PRD reference %j without touching GitHub (no silent normalization)",
    async (ref) => {
      const fake = fakePMS();
      const error = await new PRDStore(fake.pms).read(ref).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PRDStoreError);
      expect((error as PRDStoreError).code).toBe("INVALID_PRD_REFERENCE");
      expect((error as PRDStoreError).message).toContain('"42"');
      expect(fake.issues.getIssue).not.toHaveBeenCalled();
    }
  );

  it("refuses an issue that is not a PRD, and a missing issue, with distinct codes", async () => {
    const fake = fakePMS({ issues: [makeIssue(7, { labels: ["bug"] })] });
    const store = new PRDStore(fake.pms);

    expect(await store.read("7").catch((e: PRDStoreError) => e.code)).toBe("NOT_A_PRD");
    expect(await store.read("8").catch((e: PRDStoreError) => e.code)).toBe("PRD_NOT_FOUND");
  });

  it("updates only a real PRD and replaces its body", async () => {
    const fake = fakePMS({
      issues: [makeIssue(42, { labels: [PRD_LABEL] }), makeIssue(7, { labels: ["bug"] })],
    });
    const store = new PRDStore(fake.pms);

    await store.update("42", { markdown: "# v2" });
    expect(fake.issues.updateIssue).toHaveBeenCalledWith("42", { description: "# v2" });

    await expect(store.update("7", { markdown: "# hijack" })).rejects.toMatchObject({
      code: "NOT_A_PRD",
    });
    expect(fake.issues.updateIssue).toHaveBeenCalledTimes(1);
  });

  it("refuses a PRD too large for an issue body before any write", async () => {
    const fake = fakePMS();
    const error = await new PRDStore(fake.pms)
      .create({ title: "Huge", markdown: "x".repeat(MAX_PRD_BODY_CHARS + 1) })
      .catch((e: unknown) => e);

    expect((error as PRDStoreError).code).toBe("PRD_TOO_LARGE");
    expect(fake.issues.createIssue).not.toHaveBeenCalled();
    expect(fake.labels.createLabel).not.toHaveBeenCalled();
  });

  it("lists PRDs by label without bodies and reports truncation", async () => {
    const fake = fakePMS();
    fake.issues.listIssuesPage.mockResolvedValue({
      issues: [makeIssue(1, { labels: [PRD_LABEL], description: "secret body" })],
      totalCount: 3,
      truncated: true,
    });

    const result = await new PRDStore(fake.pms).list();

    expect(fake.issues.listIssuesPage).toHaveBeenCalledWith(
      expect.objectContaining({ labels: [PRD_LABEL] })
    );
    expect(result).toMatchObject({ total: 3, truncated: true });
    expect(result.items[0]).not.toHaveProperty("markdown");
  });

  it("renders every feature, story and acceptance criterion into the issue markdown", () => {
    const md = prdToMarkdown(samplePRD());

    expect(md).toContain("<!-- mcp-gpm:prd id=prd-1 version=1.2.0 -->");
    expect(md).toContain("### One-click pay (high, complexity: medium)");
    expect(md).toContain("- As a buyer I pay in one click");
    expect(md).toContain("- Card is tokenised");
    expect(md).toContain("- Receipt emailed");
    expect(md).toContain("### Out of scope");
    expect(md).toContain("- Beta");
  });
});
