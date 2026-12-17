import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
} from "../../../../../../domain/contract";
import { GitHubConfig } from "../../../../../../infrastructure/github/GitHubConfig";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageReleases } from "../../../../../../infrastructure/tools/compound/tools/manage_releases/executor";
import { manageReleasesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_releases/schema";
import { asOctokit } from "../../../../../helpers/mockTypes";

const github = vi.hoisted(() => ({
  octokit: undefined as unknown,
  scope: [] as Array<[string | undefined, string | undefined]>,
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getRepoFactory: (scope?: { owner?: string; repo?: string }) => {
    const { owner, repo } = scope ?? {};
    github.scope.push([owner, repo]);
    return {
      getOctokit: () => github.octokit,
      getConfig: () => new GitHubConfig(owner ?? "o", repo ?? "r"),
    };
  },
}));

const raw = (id: number) => ({
  id,
  tag_name: `v${id}`,
  name: `Release ${id}`,
  body: `notes ${id}`,
  draft: false,
  prerelease: false,
  target_commitish: "main",
  created_at: "2026-01-01T00:00:00Z",
  published_at: "2026-01-02T00:00:00Z",
  html_url: `https://github.com/o/r/releases/tag/v${id}`,
  author: { login: "alice" },
  assets: [{}, {}],
});

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

const outputOf = (action: string) => {
  const output = manageReleasesTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

function expectValidNextActions(outcome: ActionOutcome) {
  for (const next of outcome.nextActions) {
    expect(next.tool).toBe("manage_releases");
    expect(manageReleasesTool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(
      true
    );
  }
}

describe("manage_releases", () => {
  const releases = [1, 2, 3].map(raw);
  let repos: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    github.scope.length = 0;
    repos = {
      listReleases: vi.fn(async ({ page, per_page }: { page: number; per_page: number }) => ({
        data: releases.slice((page - 1) * per_page, page * per_page),
        headers:
          page * per_page < releases.length
            ? { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` }
            : {},
      })),
      getRelease: vi.fn(async ({ release_id }: { release_id: number }) => {
        const found = releases.find((r) => r.id === release_id);
        if (!found) throw httpError(404, "Not Found");
        return { data: found };
      }),
      createRelease: vi.fn(async (p: { tag_name: string }) => ({
        data: { ...raw(9), tag_name: p.tag_name },
      })),
      updateRelease: vi.fn(),
      deleteRelease: vi.fn(async () => ({ data: undefined })),
      getLatestRelease: vi.fn(),
    };
    github.octokit = asOctokit({ rest: { repos } });
  });

  it("answers an unknown release as NOT_FOUND with a hint naming the id and next actions", async () => {
    repos.deleteRelease.mockRejectedValueOnce(httpError(404, "Not Found"));
    const outcome = (await executeManageReleases({
      action: "delete",
      releaseId: 999999,
      dryRun: false,
    })) as ActionOutcome;
    expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((outcome.state as { hint?: string }).hint).toContain("999999");
    expect(outcome.nextActions.map((n) => n.tool)).toContain("discover_tools");
  });

  it("lists every release exactly once by following nextCursor, in the summary view", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageReleases({
        action: "list",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual([
          "draft",
          "id",
          "name",
          "prerelease",
          "publishedAt",
          "tagName",
          "url",
        ]);
        seen.push(item.id as number);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual([1, 2, 3]);
    expect(repos.listReleases.mock.calls.map(([p]) => p.page)).toEqual([1, 2]);
  });

  it("returns notes, target and asset count in the detail view", async () => {
    const page = (await executeManageReleases({
      action: "list",
      limit: 10,
      view: "detail",
    })) as ListResult<Record<string, unknown>>;

    expect(page.items[0]).toMatchObject({
      body: "notes 1",
      targetCommitish: "main",
      assetCount: 2,
      author: "alice",
    });
  });

  it("answers a tag that already has a release as ok:false VALIDATION_FAILED with GitHub's reason", async () => {
    repos.createRelease.mockRejectedValueOnce(httpError(422, "Validation Failed: already_exists"));

    const outcome = (await executeManageReleases({
      action: "create",
      tagName: "v1",
    })) as ActionOutcome;

    expect(outputOf("create").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "VALIDATION_FAILED" });
    expect(outcome.state?.message).toMatch(/already_exists/);
  });

  it("creates a release for a tag and recommends reading it back in the same repository", async () => {
    const outcome = (await executeManageReleases({
      action: "create",
      owner: "acme",
      repo: "widgets",
      tagName: "v9",
      generateReleaseNotes: true,
    })) as ActionOutcome<{ tagName: string }>;

    expect(outcome.ok).toBe(true);
    expect(outcome.data?.tagName).toBe("v9");
    expect(repos.createRelease).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "widgets",
        tag_name: "v9",
        generate_release_notes: true,
      })
    );
    expect(outcome.nextActions[0].args).toMatchObject({ owner: "acme", repo: "widgets" });
    expectValidNextActions(outcome);
  });

  it("a delete dry run deletes nothing and offers the real delete as a destructive next action", async () => {
    const outcome = (await executeManageReleases({
      action: "delete",
      releaseId: 2,
      dryRun: true,
    })) as ActionOutcome<{ deleted: boolean; release: { tagName: string } }>;

    expect(outputOf("delete").safeParse(outcome).success).toBe(true);
    expect(outcome.data).toMatchObject({ deleted: false, release: { tagName: "v2" } });
    expect(repos.deleteRelease).not.toHaveBeenCalled();
    expect(outcome.nextActions[0]).toMatchObject({
      effect: "destructive",
      args: { action: "delete", releaseId: 2, dryRun: false },
    });
    expectValidNextActions(outcome);
  });

  it("deletes the release, and answers an unknown release as ok:false NOT_FOUND without deleting", async () => {
    const done = (await executeManageReleases({
      action: "delete",
      releaseId: 1,
      dryRun: false,
    })) as ActionOutcome<{ deleted: boolean }>;
    expect(done.data?.deleted).toBe(true);
    expect(repos.deleteRelease).toHaveBeenCalledTimes(1);

    const missing = (await executeManageReleases({
      action: "delete",
      releaseId: 99,
      dryRun: false,
    })) as ActionOutcome;
    expect(missing).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(repos.deleteRelease).toHaveBeenCalledTimes(1);
  });

  it("a repository without releases is ok with hasRelease:false and a way to look further, not an error", async () => {
    repos.getLatestRelease.mockRejectedValueOnce(httpError(404, "Not Found"));

    const outcome = (await executeManageReleases({ action: "get_latest" })) as ActionOutcome;

    expect(outputOf("get_latest").safeParse(outcome).success).toBe(true);
    expect(outcome.ok).toBe(true);
    expect(outcome.state).toEqual({ hasRelease: false });
    expect(outcome.data).toBeUndefined();
    expectValidNextActions(outcome);
  });

  it("returns the latest release when there is one", async () => {
    repos.getLatestRelease.mockResolvedValueOnce({ data: raw(3) });

    const outcome = (await executeManageReleases({ action: "get_latest" })) as ActionOutcome<{
      tagName: string;
    }>;

    expect(outcome.ok).toBe(true);
    expect(outcome.data?.tagName).toBe("v3");
  });

  it("rejects the old snake_case parameters and a missing release id, naming what is valid", () => {
    expect(explainInvalidCall(manageReleasesTool, { action: "create", tag_name: "v1" })).toContain(
      "Unknown parameter 'tag_name'"
    );
    expect(explainInvalidCall(manageReleasesTool, { action: "get" })).toContain(
      "Missing required parameter 'releaseId'"
    );
  });
});
