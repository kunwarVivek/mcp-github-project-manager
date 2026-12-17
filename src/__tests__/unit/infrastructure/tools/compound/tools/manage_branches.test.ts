import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
} from "../../../../../../domain/contract";
import { GitHubConfig } from "../../../../../../infrastructure/github/GitHubConfig";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageBranches } from "../../../../../../infrastructure/tools/compound/tools/manage_branches/executor";
import { manageBranchesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_branches/schema";
import { asOctokit } from "../../../../../helpers/mockTypes";

const github = vi.hoisted(() => ({ octokit: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getRepoFactory: (scope?: { owner?: string; repo?: string }) => ({
    getOctokit: () => github.octokit,
    getConfig: () => new GitHubConfig(scope?.owner ?? "o", scope?.repo ?? "r"),
  }),
}));

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

const PLAN_MESSAGE = "Upgrade to GitHub Pro or make this repository public to enable this feature.";

/** What GitHub returns for a branch that has rich protection configured. */
const protectedBranch = {
  url: "https://api.github.com/x",
  required_status_checks: {
    strict: true,
    contexts: ["ci/build"],
    checks: [{ context: "ci/build", app_id: 15368 }],
  },
  enforce_admins: { enabled: false },
  required_pull_request_reviews: {
    dismissal_restrictions: { users: [{ login: "carol" }], teams: [{ slug: "leads" }], apps: [] },
    dismiss_stale_reviews: true,
    require_code_owner_reviews: true,
    required_approving_review_count: 2,
    require_last_push_approval: true,
    bypass_pull_request_allowances: { users: [], teams: [{ slug: "release" }], apps: [] },
  },
  restrictions: { users: [{ login: "alice" }], teams: [{ slug: "eng" }], apps: [] },
  required_linear_history: { enabled: true },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
};

const outputOf = (action: string) => {
  const output = manageBranchesTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

function expectValidNextActions(outcome: ActionOutcome) {
  for (const next of outcome.nextActions) {
    expect(next.tool).toBe("manage_branches");
    expect(manageBranchesTool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(
      true
    );
  }
}

describe("manage_branches", () => {
  let repos: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    repos = {
      getBranchProtection: vi.fn(async () => ({ data: protectedBranch })),
      updateBranchProtection: vi.fn(async (p: Record<string, unknown>) => ({
        data: { ...protectedBranch, enforce_admins: { enabled: p.enforce_admins === true } },
      })),
      deleteBranchProtection: vi.fn(async () => ({ data: undefined })),
      listBranches: vi.fn(),
    };
    github.octokit = asOctokit({ rest: { repos } });
  });

  it("answers branch protection on a free private repository as ok:false PLAN_REQUIRED with GitHub's message", async () => {
    repos.getBranchProtection.mockRejectedValueOnce(httpError(403, PLAN_MESSAGE));
    repos.updateBranchProtection.mockRejectedValueOnce(httpError(403, PLAN_MESSAGE));

    const read = (await executeManageBranches({
      action: "get_protection",
      branch: "main",
    })) as ActionOutcome;
    expect(outputOf("get_protection").safeParse(read).success).toBe(true);
    expect(read).toMatchObject({ ok: false, code: "PLAN_REQUIRED" });
    expect(read.state?.message).toMatch(/Upgrade to GitHub Pro/);

    repos.getBranchProtection.mockRejectedValueOnce(httpError(403, PLAN_MESSAGE));
    const write = (await executeManageBranches({
      action: "update_protection",
      branch: "main",
      enforce_admins: true,
      dryRun: false,
    })) as ActionOutcome;
    expect(write).toMatchObject({ ok: false, code: "PLAN_REQUIRED" });
    expect(repos.updateBranchProtection).not.toHaveBeenCalled();
  });

  it("reports an unprotected branch as ok with protected:false and previews a protection to start from", async () => {
    repos.getBranchProtection.mockRejectedValueOnce(httpError(404, "Branch not protected"));

    const outcome = (await executeManageBranches({
      action: "get_protection",
      branch: "dev",
    })) as ActionOutcome<{ protected: boolean }>;

    expect(outputOf("get_protection").safeParse(outcome).success).toBe(true);
    expect(outcome.ok).toBe(true);
    expect(outcome.data).toEqual({ protected: false });
    expect(outcome.nextActions[0].args).toMatchObject({
      action: "update_protection",
      branch: "dev",
      dryRun: true,
    });
    expectValidNextActions(outcome);
  });

  it("answers an unknown branch as ok:false NOT_FOUND, not as 'unprotected'", async () => {
    repos.getBranchProtection.mockRejectedValueOnce(httpError(404, "Branch not found"));

    const outcome = (await executeManageBranches({
      action: "get_protection",
      branch: "nope",
    })) as ActionOutcome;

    expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("names the unknown branch in the NOT_FOUND hint and offers next actions", async () => {
    repos.getBranchProtection.mockRejectedValueOnce(httpError(404, "Branch not found"));
    const outcome = (await executeManageBranches({
      action: "get_protection",
      branch: "nope",
    })) as ActionOutcome;
    expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((outcome.state as { hint?: string }).hint).toContain("nope");
    expect(outcome.nextActions.map((n) => n.tool)).toContain("discover_tools");
  });

  it("a partial update keeps every rule it was not asked to change, including nested ones", async () => {
    const outcome = (await executeManageBranches({
      action: "update_protection",
      branch: "main",
      enforce_admins: true,
      dryRun: false,
    })) as ActionOutcome<{ applied: boolean; changes: Record<string, unknown> }>;

    expect(outputOf("update_protection").safeParse(outcome).success).toBe(true);
    expect(outcome.ok).toBe(true);
    expect(outcome.data?.applied).toBe(true);
    expect(Object.keys(outcome.data?.changes ?? {})).toEqual(["enforce_admins"]);

    const sent = repos.updateBranchProtection.mock.calls[0][0];
    expect(sent.enforce_admins).toBe(true);
    expect(sent.required_status_checks).toEqual({
      strict: true,
      contexts: ["ci/build"],
      checks: [{ context: "ci/build", app_id: 15368 }],
    });
    expect(sent.required_pull_request_reviews).toMatchObject({
      required_approving_review_count: 2,
      require_last_push_approval: true,
      dismissal_restrictions: { users: ["carol"], teams: ["leads"], apps: [] },
      bypass_pull_request_allowances: { users: [], teams: ["release"], apps: [] },
    });
    expect(sent.restrictions).toEqual({ users: ["alice"], teams: ["eng"], apps: [] });
    expect(sent.required_linear_history).toBe(true);
    expectValidNextActions(outcome);
  });

  it("null disables a rule that was set", async () => {
    await executeManageBranches({
      action: "update_protection",
      branch: "main",
      required_status_checks: null,
      dryRun: false,
    });

    expect(repos.updateBranchProtection.mock.calls[0][0].required_status_checks).toBeNull();
  });

  it("naming one review setting leaves the other review settings as they are", async () => {
    await executeManageBranches({
      action: "update_protection",
      branch: "main",
      required_pull_request_reviews: { required_approving_review_count: 1 },
      dryRun: false,
    });

    expect(
      repos.updateBranchProtection.mock.calls[0][0].required_pull_request_reviews
    ).toMatchObject({
      required_approving_review_count: 1,
      require_code_owner_reviews: true,
      require_last_push_approval: true,
      dismiss_stale_reviews: true,
    });
  });

  it("an update dry run sends nothing, lists the changes and offers the real call", async () => {
    const outcome = (await executeManageBranches({
      action: "update_protection",
      branch: "main",
      required_pull_request_reviews: { required_approving_review_count: 1 },
      dryRun: true,
    })) as ActionOutcome<{ applied: boolean; changes: Record<string, unknown> }>;

    expect(repos.updateBranchProtection).not.toHaveBeenCalled();
    expect(outcome.data?.applied).toBe(false);
    expect(Object.keys(outcome.data?.changes ?? {})).toEqual(["required_pull_request_reviews"]);
    expect(outcome.nextActions[0].args).toMatchObject({
      action: "update_protection",
      branch: "main",
      dryRun: false,
    });
    expectValidNextActions(outcome);
  });

  it("protecting an unprotected branch sends the four rules GitHub insists on", async () => {
    repos.getBranchProtection.mockRejectedValueOnce(httpError(404, "Branch not protected"));

    await executeManageBranches({
      action: "update_protection",
      branch: "dev",
      required_linear_history: true,
      dryRun: false,
    });

    expect(repos.updateBranchProtection.mock.calls[0][0]).toMatchObject({
      required_status_checks: null,
      enforce_admins: false,
      required_pull_request_reviews: null,
      restrictions: null,
      required_linear_history: true,
    });
  });

  it("a delete dry run returns the rules that would be removed and removes nothing", async () => {
    const outcome = (await executeManageBranches({
      action: "delete_protection",
      branch: "main",
      dryRun: true,
    })) as ActionOutcome<{ deleted: boolean; rules: { enforce_admins: boolean } }>;

    expect(outputOf("delete_protection").safeParse(outcome).success).toBe(true);
    expect(outcome.data?.deleted).toBe(false);
    expect(outcome.data?.rules.enforce_admins).toBe(false);
    expect(repos.deleteBranchProtection).not.toHaveBeenCalled();
    expect(outcome.nextActions[0]).toMatchObject({
      effect: "destructive",
      args: { action: "delete_protection", dryRun: false },
    });
    expectValidNextActions(outcome);
  });

  it("deletes protection and reports the removed rules; an unprotected branch is NOT_PROTECTED", async () => {
    const done = (await executeManageBranches({
      action: "delete_protection",
      branch: "main",
      dryRun: false,
    })) as ActionOutcome<{ deleted: boolean }>;
    expect(done.data?.deleted).toBe(true);
    expect(repos.deleteBranchProtection).toHaveBeenCalledTimes(1);

    repos.getBranchProtection.mockRejectedValueOnce(httpError(404, "Branch not protected"));
    const none = (await executeManageBranches({
      action: "delete_protection",
      branch: "dev",
      dryRun: false,
    })) as ActionOutcome;
    expect(none).toMatchObject({ ok: false, code: "NOT_PROTECTED" });
    expect(repos.deleteBranchProtection).toHaveBeenCalledTimes(1);
  });

  it("lists every branch exactly once by following nextCursor", async () => {
    const all = ["main", "dev", "release"].map((name) => ({
      name,
      protected: name === "main",
      commit: { sha: `sha-${name}` },
    }));
    repos.listBranches.mockImplementation(
      async ({ page, per_page }: { page: number; per_page: number }) => ({
        data: all.slice((page - 1) * per_page, page * per_page),
        headers:
          page * per_page < all.length
            ? { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` }
            : {},
      })
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageBranches({
        action: "list_branches",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list_branches").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(["name", "protected"]);
        seen.push(item.name as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["main", "dev", "release"]);
  });

  it("rejects the old perPage/page parameters and a missing branch, naming what is valid", () => {
    expect(
      explainInvalidCall(manageBranchesTool, { action: "list_branches", perPage: 10 })
    ).toContain("Unknown parameter 'perPage'");
    expect(explainInvalidCall(manageBranchesTool, { action: "get_protection" })).toContain(
      "Missing required parameter 'branch'"
    );
  });
});
