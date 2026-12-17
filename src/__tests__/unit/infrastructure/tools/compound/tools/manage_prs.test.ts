import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
} from "../../../../../../domain/contract";
import { GitHubApiError } from "../../../../../../domain/errors";
import type { PullRequestDetails } from "../../../../../../infrastructure/github/repositories/GitHubPullRequestRepository";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManagePrs } from "../../../../../../infrastructure/tools/compound/tools/manage_prs/executor";
import { managePrsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_prs/schema";
import { PullRequestService } from "../../../../../../services/PullRequestService";
import { asFactory } from "../../../../../helpers/mockTypes";

const pms = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ pullRequests: pms.service }),
}));

const pr = (number: number): PullRequestDetails => ({
  number,
  title: `PR ${number}`,
  state: "open",
  draft: number === 2,
  body: `body ${number}`,
  head: "feature",
  base: "main",
  user: "alice",
  merged: false,
  url: `https://github.com/o/r/pull/${number}`,
  updatedAt: "2026-01-01T00:00:00Z",
});

function fakeRepository() {
  const all = [1, 2, 3, 4, 5].map(pr);
  return {
    listPage: vi.fn(async ({ page, perPage }: { page: number; perPage: number }) => ({
      items: all.slice((page - 1) * perPage, page * perPage),
      hasNext: page * perPage < all.length,
    })),
    update: vi.fn(),
    merge: vi.fn(),
    getMergeability: vi.fn(),
    createReview: vi.fn(),
    create: vi.fn(),
  };
}

const outputOf = (action: string) => {
  const output = managePrsTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

/** Every recommended call must be accepted by the tool it targets. */
function expectValidNextActions(outcome: ActionOutcome) {
  for (const next of outcome.nextActions) {
    expect(next.tool).toBe("manage_prs");
    expect(managePrsTool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(true);
  }
}

describe("manage_prs", () => {
  let repo: ReturnType<typeof fakeRepository>;

  beforeEach(() => {
    repo = fakeRepository();
    pms.service = new PullRequestService(asFactory({ createPullRequestRepository: () => repo }));
  });

  it("lists every pull request exactly once by following nextCursor, in the summary view", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManagePrs({
        action: "list",
        state: "open",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual([
          "draft",
          "number",
          "state",
          "title",
          "url",
          "user",
        ]);
        seen.push(item.number as number);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(repo.listPage.mock.calls.map(([o]) => o.page)).toEqual([1, 2, 3]);
  });

  it("returns full entities (body, branches) in the detail view", async () => {
    const page = (await executeManagePrs({
      action: "list",
      state: "all",
      limit: 5,
      view: "detail",
    })) as ListResult<PullRequestDetails>;

    expect(page.view).toBe("detail");
    expect(page.items[0]).toMatchObject({ body: "body 1", head: "feature", base: "main" });
    expect(repo.listPage).toHaveBeenCalledWith({ state: "all", page: 1, perPage: 5 });
  });

  it.each([
    ["update", { action: "update", pullNumber: 999999, title: "x" }, "update"],
    ["merge", { action: "merge", pullNumber: 999999, dryRun: false }, "merge"],
    ["dry-run merge", { action: "merge", pullNumber: 999999, dryRun: true }, "merge"],
    [
      "create_review",
      { action: "create_review", pullNumber: 999999, event: "APPROVE" },
      "create_review",
    ],
  ] as const)(
    "answers %s on an unknown pull request as NOT_FOUND with state.hint and nextActions",
    async (_n, call, action) => {
      const notFound = new GitHubApiError("Not Found", 404, "API_ERROR");
      repo.update.mockRejectedValue(notFound);
      repo.merge.mockRejectedValue(notFound);
      repo.getMergeability.mockRejectedValue(notFound);
      repo.createReview.mockRejectedValue(notFound);

      const outcome = (await executeManagePrs(call as never)) as ActionOutcome;

      expect(outputOf(action).safeParse(outcome).success).toBe(true);
      expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(outcome.state?.hint).toMatch(/999999/);
      expect(outcome.nextActions.length).toBeGreaterThan(0);
      expect(outcome.nextActions.map((n) => n.tool)).toContain("discover_tools");
      expectValidNextActions({
        ...outcome,
        nextActions: outcome.nextActions.filter((n) => n.tool === "manage_prs"),
      });
    }
  );

  it("answers a merge GitHub refuses as ok:false NOT_MERGEABLE with GitHub's reason and a way to look closer", async () => {
    repo.getMergeability.mockResolvedValueOnce({
      number: 7,
      state: "open",
      merged: false,
      draft: false,
      mergeable: false,
      mergeableState: "dirty",
      headSha: "c".repeat(40),
      mergeCommitSha: null,
    });
    repo.merge.mockRejectedValueOnce(
      new GitHubApiError("Pull Request is not mergeable", 405, "API_ERROR")
    );

    const outcome = (await executeManagePrs({
      action: "merge",
      pullNumber: 7,
      dryRun: false,
    })) as ActionOutcome;

    expect(outputOf("merge").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "NOT_MERGEABLE" });
    expect(outcome.state?.message).toMatch(/not mergeable/);
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual(["get"]);
    expectValidNextActions(outcome);
  });

  it("a second merge of a merged pull request is refused NOT_MERGEABLE with the merge commit and a get next action", async () => {
    repo.getMergeability.mockResolvedValueOnce({
      number: 7,
      state: "closed",
      merged: true,
      draft: false,
      mergeable: null,
      mergeableState: "unknown",
      headSha: "c".repeat(40),
      mergeCommitSha: "d".repeat(40),
    });

    const outcome = (await executeManagePrs({
      action: "merge",
      pullNumber: 7,
      dryRun: false,
    })) as ActionOutcome;

    expect(outputOf("merge").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "NOT_MERGEABLE" });
    expect(outcome.state?.message).toContain("d".repeat(40));
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual(["get"]);
    expect(repo.merge).not.toHaveBeenCalled();
  });

  it("a merge dry run never merges and recommends the reviewed-head merge when nothing blocks it", async () => {
    repo.getMergeability.mockResolvedValueOnce({
      number: 7,
      state: "open",
      merged: false,
      draft: false,
      mergeable: true,
      mergeableState: "clean",
      headSha: "a".repeat(40),
      mergeCommitSha: null,
    });

    const outcome = (await executeManagePrs({
      action: "merge",
      pullNumber: 7,
      mergeMethod: "squash",
      dryRun: true,
    })) as ActionOutcome<{ wouldMerge: boolean }>;

    expect(outputOf("merge").safeParse(outcome).success).toBe(true);
    expect(outcome.ok).toBe(true);
    expect(outcome.data?.wouldMerge).toBe(true);
    expect(repo.merge).not.toHaveBeenCalled();
    const [next] = outcome.nextActions;
    expect(next.effect).toBe("destructive");
    expect(next.args).toMatchObject({
      action: "merge",
      pullNumber: 7,
      mergeMethod: "squash",
      sha: "a".repeat(40),
      dryRun: false,
    });
    expectValidNextActions(outcome);
  });

  it("a dry run on a draft says why it would not merge and does not offer the merge", async () => {
    repo.getMergeability.mockResolvedValueOnce({
      number: 2,
      state: "open",
      merged: false,
      draft: true,
      mergeable: true,
      mergeableState: "draft",
      headSha: "b".repeat(40),
      mergeCommitSha: null,
    });

    const outcome = (await executeManagePrs({
      action: "merge",
      pullNumber: 2,
      dryRun: true,
    })) as ActionOutcome<{ wouldMerge: boolean; reasons: string[] }>;

    expect(outcome.data?.wouldMerge).toBe(false);
    expect(outcome.data?.reasons.join(" ")).toMatch(/draft/i);
    expect(outcome.nextActions.every((n) => n.effect === "read")).toBe(true);
  });

  it("refuses REQUEST_CHANGES with nothing to say as ok:false BODY_REQUIRED without calling GitHub", async () => {
    const outcome = (await executeManagePrs({
      action: "create_review",
      pullNumber: 3,
      event: "REQUEST_CHANGES",
    })) as ActionOutcome;

    expect(outputOf("create_review").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "BODY_REQUIRED" });
    expect(repo.createReview).not.toHaveBeenCalled();
  });

  it("creates a review and recommends listing the reviews", async () => {
    repo.createReview.mockResolvedValueOnce({ id: 9, user: "bob", state: "APPROVED", body: "" });

    const outcome = (await executeManagePrs({
      action: "create_review",
      pullNumber: 3,
      event: "APPROVE",
    })) as ActionOutcome;

    expect(outputOf("create_review").safeParse(outcome).success).toBe(true);
    expect(outcome.ok).toBe(true);
    expectValidNextActions(outcome);
  });

  it("rejects an unknown parameter and a missing required one, naming what is valid", () => {
    expect(explainInvalidCall(managePrsTool, { action: "list", perPage: 5 })).toContain(
      "Valid parameters for manage_prs.list: state, owner, repo, limit, cursor, view"
    );
    expect(explainInvalidCall(managePrsTool, { action: "merge" })).toContain(
      "Missing required parameter 'pullNumber'"
    );
    expect(
      explainInvalidCall(managePrsTool, { action: "update", pullNumber: 1, state: "all" })
    ).toBeDefined();
  });
});
