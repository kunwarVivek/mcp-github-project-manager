import { act, dataOf, entity, listAll, listPage, outcome, send, str } from "../journeys/support";
import { isRecord } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { gh, githubToken } from "../runtime/github";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need, put } from "../state";
import { Checks, expectNotFound, expectTyped } from "./project";

function numberOf(data: unknown, key: string, what: string): number {
  if (isRecord(data) && typeof data[key] === "number") return data[key];
  throw new Error(`${what} returned no numeric ${key}: ${JSON.stringify(data).slice(0, 300)}`);
}

/**
 * Out-of-band GitHub fixtures the product cannot create (a git branch with a
 * commit). Isolated here; every artifact is recorded in the manifest.
 */
interface RepoInfo {
  defaultBranch: string;
  isPrivate: boolean;
}

async function repoInfo(token: string, ctx: SeedContext): Promise<RepoInfo> {
  const data = await gh(token, "GET", `/repos/${ctx.owner}/${ctx.repo}`);
  if (!isRecord(data) || typeof data.default_branch !== "string") {
    throw new Error("GitHub repo lookup returned no default_branch");
  }
  return { defaultBranch: data.default_branch, isPrivate: data.private === true };
}

/** A branch cut from `base`'s head, recorded for cleanup. */
async function createBranchRef(
  token: string,
  ctx: SeedContext,
  base: string,
  branch: string
): Promise<void> {
  const ref = await gh(token, "GET", `/repos/${ctx.owner}/${ctx.repo}/git/ref/heads/${base}`);
  const obj = isRecord(ref) ? ref.object : undefined;
  const sha = isRecord(obj) && typeof obj.sha === "string" ? obj.sha : undefined;
  if (!sha) throw new Error(`could not resolve sha of ${base}`);
  await gh(token, "POST", `/repos/${ctx.owner}/${ctx.repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha,
  });
  ctx.manifest.record({
    domain: "delivery",
    kind: "branch (out-of-band)",
    id: branch,
    restCleanup: {
      method: "DELETE",
      path: `/repos/${ctx.owner}/${ctx.repo}/git/refs/heads/${branch}`,
    },
  });
}

async function createBranchWithCommit(
  token: string,
  ctx: SeedContext,
  base: string,
  branch: string
): Promise<void> {
  await createBranchRef(token, ctx, base, branch);
  await gh(
    token,
    "PUT",
    `/repos/${ctx.owner}/${ctx.repo}/contents/seed/${ctx.runId}/refund-api.md`,
    {
      message: `seed(${ctx.runId}): add refund initiation endpoint notes`,
      content: Buffer.from(`# Refund initiation endpoint\n\nSeed run ${ctx.runId}.\n`).toString(
        "base64"
      ),
      branch,
    }
  );
}

export const domain = defineDomain({
  name: "delivery",
  dependsOn: ["work-breakdown"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 20, full: 20 },
  async run(ctx) {
    // Cheap reads (smoke and full): the repo's branches, PRs and releases are reachable
    // and answer with the ListResult envelope.
    const branches = await listAll(ctx, "manage_branches", { action: "list_branches", limit: 10 });
    if (branches.items.length === 0) {
      throw new Error("manage_branches/list_branches returned no branches for the scratch repo");
    }
    listPage(
      (await ctx.client.call("manage_prs", { action: "list", state: "all", limit: 5 })).data,
      "manage_prs/list"
    );
    listPage(
      (await ctx.client.call("manage_releases", { action: "list" })).data,
      "manage_releases/list"
    );
    if (ctx.tier === "smoke") return;

    const token = await githubToken();
    const info = await repoInfo(token, ctx);
    const task = need(ctx.shared, "work.tasks")[0];
    if (!task) throw new Error("delivery needs at least one task from work-breakdown");

    // --- Pull request linked to a task -----------------------------------
    const branch = `seed/${ctx.runId}-refund-api`;
    await createBranchWithCommit(token, ctx, info.defaultBranch, branch);
    put(ctx.shared, "delivery.branch", branch);

    const { items: listedBranches } = await listAll(ctx, "manage_branches", {
      action: "list_branches",
      limit: 100,
    });
    const branchNames = listedBranches.map((b) => b.name);
    if (!branchNames.includes(branch)) {
      throw new Error(
        `list_branches lacks fixture branch ${branch}; observed ${JSON.stringify(branchNames)}`
      );
    }

    const prTitle = tagged(ctx, "Add refund initiation endpoint");
    const created = dataOf(
      await act(ctx, "manage_prs", {
        action: "create",
        title: prTitle,
        head: branch,
        base: info.defaultBranch,
        body: `Implements the refund initiation endpoint.\n\nCloses #${task.number}`,
      }),
      "manage_prs/create"
    );
    const prNumber = numberOf(created, "number", "manage_prs/create");
    put(ctx.shared, "delivery.prNumber", prNumber);
    ctx.manifest.record({
      domain: "delivery",
      kind: "pull-request",
      id: String(prNumber),
      number: prNumber,
      cleanup: {
        tool: "manage_prs",
        args: { action: "update", pullNumber: prNumber, state: "closed" },
      },
    });

    const got = await entity(ctx, "manage_prs", { action: "get", pullNumber: prNumber });
    if (got.title !== prTitle) {
      throw new Error(
        `manage_prs/get title expected "${prTitle}", observed ${JSON.stringify(got).slice(0, 300)}`
      );
    }
    if (typeof got.body !== "string" || !got.body.includes(`Closes #${task.number}`)) {
      throw new Error(
        `PR #${prNumber} body lacks "Closes #${task.number}": ${JSON.stringify(got.body)}`
      );
    }
    if (got.head !== branch) {
      throw new Error(
        `PR #${prNumber} head expected ${branch}, observed ${JSON.stringify(got.head)}`
      );
    }

    const { items: open } = await listAll(ctx, "manage_prs", {
      action: "list",
      state: "open",
      limit: 50,
    });
    const openNumbers = open.map((p) => p.number);
    if (!openNumbers.includes(prNumber)) {
      throw new Error(
        `manage_prs/list(open) lacks PR #${prNumber}; observed ${JSON.stringify(openNumbers)}`
      );
    }

    const newBody = `Implements the refund initiation endpoint (seed ${ctx.runId}).\n\nCloses #${task.number}`;
    await act(ctx, "manage_prs", { action: "update", pullNumber: prNumber, body: newBody });
    const reread = await entity(ctx, "manage_prs", { action: "get", pullNumber: prNumber });
    if (reread.body !== newBody) {
      throw new Error(
        `manage_prs/update did not persist the body; observed ${JSON.stringify(reread).slice(0, 300)}`
      );
    }

    // A merge preview never merges: the PR stays open and the answer says what a real merge would do.
    const preview = dataOf(
      await act(ctx, "manage_prs", {
        action: "merge",
        pullNumber: prNumber,
        mergeMethod: "squash",
        dryRun: true,
      }),
      "manage_prs/merge dryRun"
    );
    if (
      preview.dryRun !== true ||
      preview.merged !== false ||
      typeof preview.wouldMerge !== "boolean"
    ) {
      throw new Error(
        `merge dryRun should report {dryRun:true, merged:false, wouldMerge}, got ${JSON.stringify(preview)}`
      );
    }
    const afterPreview = await entity(ctx, "manage_prs", { action: "get", pullNumber: prNumber });
    if (afterPreview.merged !== false || afterPreview.state !== "open") {
      throw new Error(
        `a merge dryRun changed the PR: ${JSON.stringify(afterPreview).slice(0, 300)}`
      );
    }

    // COMMENT only: GitHub rejects APPROVE/REQUEST_CHANGES on your own PR.
    await act(ctx, "manage_prs", {
      action: "create_review",
      pullNumber: prNumber,
      event: "COMMENT",
      body: `Seed ${ctx.runId}: looks reasonable, one naming nit.`,
    });
    const reviews = await listAll(ctx, "manage_prs", {
      action: "list_reviews",
      pullNumber: prNumber,
    });
    if (reviews.items.length < 1) {
      throw new Error(
        `manage_prs/list_reviews for #${prNumber} returned no review after create_review`
      );
    }

    // --- Release: draft -> get -> update -> delete preview ------------------
    const tag = `v0.1.0-seed.${ctx.runId}`;
    const rel = dataOf(
      await act(ctx, "manage_releases", {
        action: "create",
        tagName: tag,
        targetCommitish: info.defaultBranch,
        name: tagged(ctx, "Instant Refunds 0.1.0"),
        body: "Seed draft release.",
        draft: true,
        prerelease: true,
      }),
      "manage_releases/create"
    );
    const releaseId = numberOf(rel, "id", "manage_releases/create");
    put(ctx.shared, "delivery.releaseTag", tag);
    ctx.manifest.record({
      domain: "delivery",
      kind: "release",
      id: String(releaseId),
      cleanup: { tool: "manage_releases", args: { action: "delete", releaseId } },
    });
    const relGot = await entity(ctx, "manage_releases", { action: "get", releaseId });
    if (relGot.tagName !== tag || relGot.draft !== true) {
      throw new Error(
        `manage_releases/get expected draft ${tag}, observed ${JSON.stringify(relGot).slice(0, 300)}`
      );
    }
    const relBody = `Seed release notes for ${ctx.runId}.`;
    await act(ctx, "manage_releases", { action: "update", releaseId, body: relBody });
    const relAfter = await entity(ctx, "manage_releases", { action: "get", releaseId });
    if (relAfter.body !== relBody) {
      throw new Error(
        `manage_releases/update did not persist body; observed ${JSON.stringify(relAfter).slice(0, 300)}`
      );
    }
    const relPreview = dataOf(
      await act(ctx, "manage_releases", { action: "delete", releaseId, dryRun: true }),
      "manage_releases/delete dryRun"
    );
    if (relPreview.dryRun !== true || relPreview.deleted === true) {
      throw new Error(
        `a release delete dryRun should delete nothing, got ${JSON.stringify(relPreview)}`
      );
    }
    await entity(ctx, "manage_releases", { action: "get", releaseId });

    const checks = new Checks(ctx);

    await checks.run("manage_releases/get_latest never answers a draft or prerelease", async () => {
      // The seed's own release is an unpublished prerelease, so GitHub's "latest" is not it.
      const latest = await act(ctx, "manage_releases", { action: "get_latest" });
      const { items } = await listAll(ctx, "manage_releases", {
        action: "list",
        view: "detail",
        limit: 100,
      });
      const published = items.find((r) => r.draft === false && r.prerelease === false);
      if (latest.state?.hasRelease === false) {
        if (published) {
          throw new Error(
            `get_latest says the repository has no release, list has published ${String(published.tagName)}`
          );
        }
        return;
      }
      const data = dataOf(latest, "manage_releases/get_latest");
      if (data.id === releaseId || data.tagName === tag) {
        throw new Error(`get_latest returned the seed's unpublished prerelease ${tag}`);
      }
      if (data.draft !== false || data.prerelease !== false) {
        throw new Error(
          `get_latest returned a draft/prerelease: ${JSON.stringify(data).slice(0, 300)}`
        );
      }
      if (!published || data.tagName !== published.tagName) {
        throw new Error(
          `get_latest ${String(data.tagName)} disagrees with the newest published release in list: ${String(published?.tagName)}`
        );
      }
    });

    await checks.run("a second pull request for the same head is a typed refusal", async () => {
      // GitHub refuses (422) a PR for a head/base pair that already has an open one.
      const duplicate = await send(ctx, "manage_prs", {
        action: "create",
        title: tagged(ctx, "Duplicate refund endpoint"),
        head: branch,
        base: info.defaultBranch,
        body: "must not open",
      });
      if (!duplicate.isError) {
        const dup = dataOf(outcome(duplicate), "duplicate create");
        const n = numberOf(dup, "number", "duplicate manage_prs/create");
        await send(ctx, "manage_prs", { action: "update", pullNumber: n, state: "closed" });
        throw new Error(`a second PR #${n} was opened for ${branch} -> ${info.defaultBranch}`);
      }
      expectTyped(duplicate, "VALIDATION_FAILED");
      const { items } = await listAll(ctx, "manage_prs", {
        action: "list",
        state: "open",
        view: "detail",
        limit: 100,
      });
      const forHead = items.filter((p) => p.head === branch);
      if (forHead.length !== 1) {
        throw new Error(`exactly one open PR must exist for ${branch}, found ${forHead.length}`);
      }
    });

    await checks.run(
      "manage_prs unknown pull request is a typed NOT_FOUND [bug 2pt.7]",
      async () => {
        for (const action of ["get", "update", "merge"] as const) {
          expectNotFound(
            await send(ctx, "manage_prs", {
              action,
              pullNumber: 999_999,
              ...(action === "update" ? { title: "x" } : {}),
            })
          );
        }
      }
    );

    await checks.run("manage_prs/merge: real merge into a throwaway base branch", async () => {
      // The merge target is a branch made for this run, never the default branch.
      const baseBranch = `seed/${ctx.runId}-merge-base`;
      const headBranch = `seed/${ctx.runId}-merge-head`;
      await createBranchRef(token, ctx, info.defaultBranch, baseBranch);
      await createBranchWithCommit(token, ctx, baseBranch, headBranch);

      // Its own issue: the shared tasks stay open for the other domains.
      const issueTitle = tagged(ctx, "Refund merge probe");
      const issue = dataOf(
        await act(ctx, "manage_issues", {
          action: "create",
          title: issueTitle,
          description: `Seed ${ctx.runId}: closed-by-PR probe`,
          idempotencyKey: stepKey(ctx, "merge-probe-issue"),
        }),
        "manage_issues/create merge probe"
      );
      const issueNumber = numberOf(issue, "number", "merge probe issue");
      ctx.manifest.record({
        domain: "delivery",
        kind: "issue",
        id: str(issue.id, "merge probe issue id"),
        number: issueNumber,
        cleanup: {
          tool: "manage_issues",
          args: { action: "update", issueId: String(issueNumber), status: "closed" },
        },
      });

      const created = dataOf(
        await act(ctx, "manage_prs", {
          action: "create",
          title: tagged(ctx, "Merge probe"),
          head: headBranch,
          base: baseBranch,
          body: `Merge probe.\n\nCloses #${issueNumber}`,
        }),
        "manage_prs/create merge probe"
      );
      const pull = numberOf(created, "number", "merge probe PR");
      ctx.manifest.record({
        domain: "delivery",
        kind: "pull-request",
        id: String(pull),
        number: pull,
        cleanup: {
          tool: "manage_prs",
          args: { action: "update", pullNumber: pull, state: "closed" },
        },
      });

      const preview = await pollUntil(
        "merge preview settles",
        async () =>
          dataOf(
            await act(ctx, "manage_prs", { action: "merge", pullNumber: pull, dryRun: true }),
            "merge dryRun"
          ),
        (p) => p.wouldMerge === true
      );
      const headSha = str(preview.headSha, "merge preview headSha");

      // A merge pinned to a head the reviewer never saw is refused and merges nothing.
      expectTyped(
        await send(ctx, "manage_prs", {
          action: "merge",
          pullNumber: pull,
          sha: "0".repeat(40),
          mergeMethod: "squash",
        }),
        "HEAD_CHANGED"
      );
      const untouched = await entity(ctx, "manage_prs", { action: "get", pullNumber: pull });
      if (untouched.merged !== false) throw new Error("a HEAD_CHANGED refusal still merged the PR");

      const merged = dataOf(
        await act(ctx, "manage_prs", {
          action: "merge",
          pullNumber: pull,
          sha: headSha,
          mergeMethod: "squash",
        }),
        "manage_prs/merge"
      );
      if (merged.merged !== true || merged.dryRun !== false || typeof merged.sha !== "string") {
        throw new Error(`merge answered ${JSON.stringify(merged).slice(0, 300)}`);
      }
      const after = await entity(ctx, "manage_prs", { action: "get", pullNumber: pull });
      if (after.merged !== true || after.state !== "closed") {
        throw new Error(
          `PR #${pull} should be merged and closed: ${JSON.stringify(after).slice(0, 300)}`
        );
      }
      // The change landed on the throwaway base: GitHub reads the file back there.
      await gh(
        token,
        "GET",
        `/repos/${ctx.owner}/${ctx.repo}/contents/seed/${ctx.runId}/refund-api.md?ref=${encodeURIComponent(baseBranch)}`
      );

      // GitHub applies "Closes #N" only to merges into the DEFAULT branch, and the product
      // does not close issues itself: merging into the throwaway base leaves the issue open.
      const issueAfter = await entity(ctx, "manage_issues", {
        action: "get",
        issueId: String(issueNumber),
      });
      if (String(issueAfter.status).toLowerCase() !== "open") {
        throw new Error(
          `merging into a non-default base must not close #${issueNumber}, status is ${String(issueAfter.status)}`
        );
      }
      // A merged PR cannot be merged again.
      expectTyped(
        await send(ctx, "manage_prs", { action: "merge", pullNumber: pull, mergeMethod: "squash" }),
        "NOT_MERGEABLE"
      );
    });

    // --- Branch protection probe -------------------------------------------
    // Private free-plan repos answer ok:false PLAN_REQUIRED; a repository where protection is
    // available answers {protected: boolean}; a missing branch is NOT_FOUND. Never a crash.
    const protection = await send(ctx, "manage_branches", {
      action: "get_protection",
      branch: info.defaultBranch,
    });
    if (protection.isError) {
      const refusal = protection.code ?? "unknown";
      if (!["PLAN_REQUIRED", "NOT_FOUND"].includes(refusal)) {
        throw new Error(
          `branch protection probe: expected ok or PLAN_REQUIRED|NOT_FOUND, got [${refusal}] ${protection.message.slice(0, 300)}`
        );
      }
      ctx.log(`delivery: get_protection refused with ${refusal} (expected on a free private repo)`);
    } else {
      const rules = dataOf(
        await act(ctx, "manage_branches", { action: "get_protection", branch: info.defaultBranch }),
        "manage_branches/get_protection"
      );
      if (typeof rules.protected !== "boolean") {
        throw new Error(
          `get_protection should report {protected: boolean}, got ${JSON.stringify(rules)}`
        );
      }
      ctx.log(
        `delivery: get_protection succeeded on ${info.defaultBranch} (protected=${rules.protected})`
      );
    }

    checks.finish();
  },
});
