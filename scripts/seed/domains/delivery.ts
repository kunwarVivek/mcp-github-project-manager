import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { act, dataOf, entity, listAll, listPage, send } from "../journeys/support";
import { isRecord } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { tagged } from "../runtime/util";
import { need, put } from "../state";

const execFileAsync = promisify(execFile);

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

async function githubToken(): Promise<string> {
  const fromEnv = process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 15_000 });
  const token = stdout.trim();
  if (!token) throw new Error("no GITHUB_TOKEN and `gh auth token` returned nothing");
  return token;
}

async function gh(
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<unknown> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as unknown) : undefined;
}

async function repoInfo(token: string, ctx: SeedContext): Promise<RepoInfo> {
  const data = await gh(token, "GET", `/repos/${ctx.owner}/${ctx.repo}`);
  if (!isRecord(data) || typeof data.default_branch !== "string") {
    throw new Error("GitHub repo lookup returned no default_branch");
  }
  return { defaultBranch: data.default_branch, isPrivate: data.private === true };
}

async function createBranchWithCommit(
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
  ctx.manifest.record({ domain: "delivery", kind: "branch (out-of-band)", id: branch });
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
  estimatePoints: { smoke: 2, full: 5 },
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
  },
});
