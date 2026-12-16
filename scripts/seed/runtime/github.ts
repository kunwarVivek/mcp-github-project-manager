import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord } from "./client";
import type { RestCleanupSpec, SeedContext } from "./context";

const execFileAsync = promisify(execFile);

/**
 * Out-of-band GitHub access for the fixtures the product cannot create
 * (git refs, file commits, pull requests whose branch must exist first).
 * Every artifact created through here is recorded in the manifest with a
 * cleanup spec; the product under test never uses this path.
 */

export async function githubToken(): Promise<string> {
  const fromEnv = process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 15_000 });
  const token = stdout.trim();
  if (!token) throw new Error("no GITHUB_TOKEN and `gh auth token` returned nothing");
  return token;
}

/** A failed REST call: carries the HTTP status so cleanup can tell "already gone" from a real failure. */
export class GitHubRestError extends Error {
  readonly status: number;

  constructor(method: string, path: string, status: number, body: string) {
    super(`GitHub ${method} ${path} -> ${status}: ${body.slice(0, 300)}`);
    this.name = "GitHubRestError";
    this.status = status;
  }
}

export async function gh(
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
  if (!res.ok) throw new GitHubRestError(method, path, res.status, text);
  return text ? (JSON.parse(text) as unknown) : undefined;
}

/** Replays a manifest `restCleanup`; 404/422 (ref or file already gone) count as done. */
export async function runRestCleanup(spec: RestCleanupSpec): Promise<"cleaned" | "alreadyGone"> {
  try {
    await gh(await githubToken(), spec.method, spec.path, spec.body);
    return "cleaned";
  } catch (error) {
    if (error instanceof GitHubRestError && (error.status === 404 || error.status === 422)) {
      return "alreadyGone";
    }
    throw error;
  }
}

export interface LinkedPr {
  branch: string;
  prNumber: number;
  /** Branch-protection-free default branch the PR targets. */
  base: string;
}

let defaultBranchCache: string | undefined;

async function defaultBranch(token: string, ctx: SeedContext): Promise<string> {
  if (defaultBranchCache) return defaultBranchCache;
  const data = await gh(token, "GET", `/repos/${ctx.owner}/${ctx.repo}`);
  if (!isRecord(data) || typeof data.default_branch !== "string") {
    throw new Error("GitHub repo lookup returned no default_branch");
  }
  defaultBranchCache = data.default_branch;
  return defaultBranchCache;
}

/** The scratch repository's default branch. */
export async function defaultBranchName(ctx: SeedContext): Promise<string> {
  return defaultBranch(await githubToken(), ctx);
}

/**
 * A pull request that closes issue `issueNumber`, created through the GitHub
 * API: a branch off the default branch, one small committed file, and a PR
 * whose body says `Closes #N`. `slug` keeps branch names unique inside a run.
 * Cleanup (reverse creation order): the PR is closed, then the branch deleted.
 * `closes: false` opens a PR that does NOT reference the issue (for the
 * PR_NOT_LINKED refusal).
 */
export async function openPullRequest(
  ctx: SeedContext,
  journey: string,
  issueNumber: number,
  slug: string,
  options: { closes?: boolean } = {}
): Promise<LinkedPr> {
  const token = await githubToken();
  const base = await defaultBranch(token, ctx);
  const repoPath = `/repos/${ctx.owner}/${ctx.repo}`;
  const branch = `seed/${ctx.runId}-${journey}-${slug}`;

  const ref = await gh(token, "GET", `${repoPath}/git/ref/heads/${base}`);
  const obj = isRecord(ref) ? ref.object : undefined;
  const sha = isRecord(obj) && typeof obj.sha === "string" ? obj.sha : undefined;
  if (!sha) throw new Error(`could not resolve sha of ${base}`);
  await gh(token, "POST", `${repoPath}/git/refs`, { ref: `refs/heads/${branch}`, sha });
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "branch (out-of-band)",
    id: branch,
    restCleanup: { method: "DELETE", path: `${repoPath}/git/refs/heads/${branch}` },
  });
  await gh(token, "PUT", `${repoPath}/contents/seed/${ctx.runId}/${journey}-${slug}.md`, {
    message: `seed(${ctx.runId}): ${journey} ${slug} for #${issueNumber}`,
    content: Buffer.from(
      `# ${journey} ${slug}\n\nSeed run ${ctx.runId}, issue #${issueNumber}.\n`
    ).toString("base64"),
    branch,
  });

  const closes = options.closes !== false;
  const created = await gh(token, "POST", `${repoPath}/pulls`, {
    title: `${journey} ${slug} [${ctx.runId}]`,
    head: branch,
    base,
    body: closes
      ? `Seed work for the ${journey} journey.\n\nCloses #${issueNumber}`
      : `Seed work for the ${journey} journey (no issue reference on purpose).`,
  });
  const prNumber = isRecord(created) && typeof created.number === "number" ? created.number : 0;
  if (!prNumber) throw new Error(`PR creation returned no number: ${JSON.stringify(created)}`);
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "pull-request",
    id: String(prNumber),
    number: prNumber,
    cleanup: {
      tool: "manage_prs",
      args: { action: "update", pullNumber: prNumber, state: "closed" },
    },
  });
  return { branch, prNumber, base };
}
