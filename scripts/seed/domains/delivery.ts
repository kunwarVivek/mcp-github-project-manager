import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { tagged } from "../runtime/util";
import { need, put } from "../state";

const execFileAsync = promisify(execFile);

function asList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of [
      "items",
      "reviews",
      "pullRequests",
      "releases",
      "branches",
      "data",
      "result",
    ]) {
      const value = data[key];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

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
    // Cheap reads (smoke and full): the repo's branches, PRs and releases are reachable.
    const branches = await ctx.client.call("manage_branches", {
      action: "list_branches",
      perPage: 10,
    });
    if (asList(branches.data).length === 0) {
      throw new Error("manage_branches/list_branches returned no branches for the scratch repo");
    }
    await ctx.client.call("manage_prs", { action: "list", state: "all", perPage: 5 });
    await ctx.client.call("manage_releases", { action: "list" });
    if (ctx.tier === "smoke") return;

    const token = await githubToken();
    const info = await repoInfo(token, ctx);
    const task = need(ctx.shared, "work.tasks")[0];
    if (!task) throw new Error("delivery needs at least one task from work-breakdown");

    // --- Pull request linked to a task -----------------------------------
    const branch = `seed/${ctx.runId}-refund-api`;
    await createBranchWithCommit(token, ctx, info.defaultBranch, branch);
    put(ctx.shared, "delivery.branch", branch);

    const listedBranches = await ctx.client.call("manage_branches", {
      action: "list_branches",
      perPage: 100,
    });
    const branchNames = asList(listedBranches.data).map((b) => (isRecord(b) ? b.name : undefined));
    if (!branchNames.includes(branch)) {
      throw new Error(
        `list_branches lacks fixture branch ${branch}; observed ${JSON.stringify(branchNames)}`
      );
    }

    const prTitle = tagged(ctx, "Add refund initiation endpoint");
    const created = await ctx.client.call("manage_prs", {
      action: "create",
      title: prTitle,
      head: branch,
      base: info.defaultBranch,
      body: `Implements the refund initiation endpoint.\n\nCloses #${task.number}`,
    });
    const prNumber = numberOf(created.data, "number", "manage_prs/create");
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

    const got = await ctx.client.call("manage_prs", { action: "get", pullNumber: prNumber });
    if (!isRecord(got.data) || got.data.title !== prTitle) {
      throw new Error(
        `manage_prs/get title expected "${prTitle}", observed ${JSON.stringify(got.data).slice(0, 300)}`
      );
    }
    if (typeof got.data.body !== "string" || !got.data.body.includes(`Closes #${task.number}`)) {
      throw new Error(
        `PR #${prNumber} body lacks "Closes #${task.number}": ${JSON.stringify(got.data.body)}`
      );
    }
    if (got.data.head !== branch) {
      throw new Error(
        `PR #${prNumber} head expected ${branch}, observed ${JSON.stringify(got.data.head)}`
      );
    }

    const open = await ctx.client.call("manage_prs", {
      action: "list",
      state: "open",
      perPage: 50,
    });
    const openNumbers = asList(open.data).map((p) => (isRecord(p) ? p.number : undefined));
    if (!openNumbers.includes(prNumber)) {
      throw new Error(
        `manage_prs/list(open) lacks PR #${prNumber}; observed ${JSON.stringify(openNumbers)}`
      );
    }

    const newBody = `Implements the refund initiation endpoint (seed ${ctx.runId}).\n\nCloses #${task.number}`;
    await ctx.client.call("manage_prs", { action: "update", pullNumber: prNumber, body: newBody });
    const reread = await ctx.client.call("manage_prs", { action: "get", pullNumber: prNumber });
    if (!isRecord(reread.data) || reread.data.body !== newBody) {
      throw new Error(
        `manage_prs/update did not persist the body; observed ${JSON.stringify(reread.data).slice(0, 300)}`
      );
    }

    // COMMENT only: GitHub rejects APPROVE/REQUEST_CHANGES on your own PR.
    await ctx.client.call("manage_prs", {
      action: "create_review",
      pullNumber: prNumber,
      event: "COMMENT",
      body: `Seed ${ctx.runId}: looks reasonable, one naming nit.`,
    });
    const reviews = await ctx.client.call("manage_prs", {
      action: "list_reviews",
      pullNumber: prNumber,
    });
    if (asList(reviews.data).length < 1) {
      throw new Error(
        `manage_prs/list_reviews for #${prNumber} returned no review after create_review`
      );
    }

    // --- Release: draft -> get -> update -----------------------------------
    const tag = `v0.1.0-seed.${ctx.runId}`;
    const rel = await ctx.client.call("manage_releases", {
      action: "create",
      tag_name: tag,
      target_commitish: info.defaultBranch,
      name: tagged(ctx, "Instant Refunds 0.1.0"),
      body: "Seed draft release.",
      draft: true,
      prerelease: true,
    });
    const releaseId = numberOf(rel.data, "id", "manage_releases/create");
    put(ctx.shared, "delivery.releaseTag", tag);
    ctx.manifest.record({
      domain: "delivery",
      kind: "release",
      id: String(releaseId),
      cleanup: { tool: "manage_releases", args: { action: "delete", releaseId } },
    });
    const relGot = await ctx.client.call("manage_releases", { action: "get", releaseId });
    if (!isRecord(relGot.data) || relGot.data.tag_name !== tag || relGot.data.draft !== true) {
      throw new Error(
        `manage_releases/get expected draft ${tag}, observed ${JSON.stringify(relGot.data).slice(0, 300)}`
      );
    }
    const relBody = `Seed release notes for ${ctx.runId}.`;
    await ctx.client.call("manage_releases", { action: "update", releaseId, body: relBody });
    const relAfter = await ctx.client.call("manage_releases", { action: "get", releaseId });
    if (!isRecord(relAfter.data) || relAfter.data.body !== relBody) {
      throw new Error(
        `manage_releases/update did not persist body; observed ${JSON.stringify(relAfter.data).slice(0, 300)}`
      );
    }

    // --- Branch protection probe -------------------------------------------
    // Private free-plan repos answer 403 "Upgrade to GitHub Pro or make this
    // repository public"; public repos answer 200 or 404 "Branch not protected".
    try {
      await ctx.client.call("manage_branches", {
        action: "get_protection",
        branch: info.defaultBranch,
      });
      ctx.log(`delivery: get_protection succeeded on ${info.defaultBranch}`);
    } catch (err) {
      if (!(err instanceof SeedToolError)) throw err;
      const typed = err.code !== "unknown" && err.code !== "transport" && err.message.length > 0;
      const known = /403|upgrade|forbidden|not protected|404/i.test(err.message);
      if (!typed || !known) {
        throw new Error(
          `branch protection probe: expected a typed 403/404 error, got code=${err.code} message=${err.message}`
        );
      }
      if (info.isPrivate && !/403|upgrade|forbidden/i.test(err.message)) {
        ctx.log(`delivery: private repo returned non-403 protection error: ${err.message}`);
      }
    }
  },
});
