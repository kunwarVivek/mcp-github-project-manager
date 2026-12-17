import { isRecord, type SeedClient, SeedToolError } from "./client";
import { runRestCleanup } from "./github";
import { resetSeedPolicyOverrides, seedPolicyOverrides } from "./policy";

/** A seed run tag: the run id, `YYYYMMDD-HHMMSS` (UTC), in titles and names. */
const TAGGED_TITLE = /\[(\d{8}-\d{6})\]/;
const SEED_LABEL = /^seed:(\d{8}-\d{6})$/;
const SEED_BRANCH = /^seed\/(\d{8}-\d{6})-/;
const SEED_AGENT = /-(\d{8}-\d{6})$/;
/** Project families the src/__tests__/e2e suites leave behind on the same owner. */
const E2E_FAMILY =
  /^(E2E Agent Project|E2E Product Project|E2E View Project|E2E Converge|G13 live|G13b legacy|Updated Test Project|Platform Test Project)/;

export type LeftoverKind =
  "project" | "issue" | "milestone" | "pull-request" | "branch" | "agent" | "label" | "policy";

export interface Leftover {
  kind: LeftoverKind;
  /** Node id, number, name: whatever identifies it to a human. */
  id: string;
  title: string;
  ageMs: number;
  /** Outcome once applied. */
  result?: string;
  remove(): Promise<"cleaned" | "alreadyGone">;
}

export interface SweepOptions {
  owner: string;
  repo: string;
  /** Only entities older than this. */
  olderThanMs: number;
  apply: boolean;
  now?: number;
}

export interface SweepReport {
  found: Leftover[];
  failed: number;
}

/** A cleanup call that fails because the entity is already gone counts as done. */
export function isAlreadyGone(error: SeedToolError): boolean {
  if (error.code === "-31002" || error.code === "-32001") return true;
  if (error.code === "NOT_FOUND" || error.code === "AGENT_NOT_FOUND") return true;
  return /not found|already (deleted|closed|removed)|does not exist|could not resolve|404/i.test(
    error.message
  );
}

/**
 * An agent holding a claim cannot be deregistered (AGENT_HOLDS_CLAIM): a journey that failed
 * mid-loop leaves its claim behind, so cleanup ends it first. Release as the holder; if the
 * product refuses (a task in review), reclaim it as the orchestrator. An agent that is already
 * gone has nothing to end.
 */
export async function endHeldClaim(client: SeedClient, agentId: string): Promise<void> {
  let taskId: string | undefined;
  try {
    const { data } = await client.call("agent_work", { action: "get_my_state", agentId });
    const task = isRecord(data) && isRecord(data.data) ? data.data.task : undefined;
    const direct = isRecord(data) ? data.task : undefined;
    const held = isRecord(task) ? task : isRecord(direct) ? direct : undefined;
    if (held && typeof held.taskId === "string") taskId = held.taskId;
  } catch (error) {
    if (error instanceof SeedToolError && isAlreadyGone(error)) return;
    throw error;
  }
  if (!taskId) return;
  const release = () =>
    client.call("agent_work", { action: "release_task", agentId, taskId, reason: "seed cleanup" });
  try {
    await release();
  } catch (error) {
    // A submission awaiting review is not a claim to give back (CLAIM_HELD): the holder takes it
    // back with withdraw_submission, then releases it. reclaim_stale cannot do this: it skips
    // agents in needs_review and agents that never heartbeated.
    if (!(error instanceof SeedToolError) || error.code !== "CLAIM_HELD") throw error;
    await client.call("agent_work", { action: "withdraw_submission", agentId, taskId });
    try {
      await release();
    } catch (releaseError) {
      // A submission that could never be reviewed (issue closed or off the board) is ENDED by the
      // withdrawal: the agent holds nothing afterwards, so there is nothing left to release.
      if (!(releaseError instanceof SeedToolError) || releaseError.code !== "NOT_TASK_OWNER") {
        throw releaseError;
      }
    }
  }
}

/** `30m`, `24h`, `7d`; milliseconds. */
export function parseDuration(text: string): number {
  const match = /^(\d+)\s*(m|h|d)$/.exec(text.trim());
  if (!match) throw new Error(`invalid duration "${text}" (expected e.g. 90m, 24h, 7d)`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
  return Number(match[1]) * unit;
}

export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

/** The run id `YYYYMMDD-HHMMSS` as a UTC timestamp. */
function tagTime(tag: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(tag);
  if (!m) return Number.NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

async function listAll(
  client: SeedClient,
  tool: string,
  args: Record<string, unknown>
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (;;) {
    const { data } = await client.call(tool, { ...args, limit: 100, cursor });
    if (!isRecord(data)) break;
    if (Array.isArray(data.items)) out.push(...data.items.filter(isRecord));
    const info = isRecord(data.pageInfo) ? data.pageInfo : {};
    if (info.hasMore !== true || typeof info.nextCursor !== "string") break;
    cursor = info.nextCursor;
  }
  return out;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Runs a product call; an already-gone refusal is a success. */
async function viaProduct(
  client: SeedClient,
  tool: string,
  args: Record<string, unknown>,
  preview?: Record<string, unknown>
): Promise<"cleaned" | "alreadyGone"> {
  try {
    if (preview) await client.call(tool, preview);
    await client.call(tool, args);
    return "cleaned";
  } catch (error) {
    if (error instanceof SeedToolError && isAlreadyGone(error)) return "alreadyGone";
    throw error;
  }
}

/**
 * Finds what seed runs and the e2e suites left on the target WITHOUT a
 * manifest, by name pattern only: projects whose title carries a run tag or
 * names an e2e family, open issues carrying a stale `seed:<run>` label, open
 * pull requests whose title carries a run tag, `seed/<run>-*` branches, agents
 * named `*-<run>`, and the stale `seed:<run>` labels. Anything that does not
 * match a pattern or is newer than the cutoff is never touched.
 *
 * Dry run (apply false) only lists. Applying removes through the product where
 * an action exists (previewing with dryRun first) and through REST otherwise.
 */
export async function sweep(client: SeedClient, options: SweepOptions): Promise<SweepReport> {
  const now = options.now ?? Date.now();
  const cutoff = now - options.olderThanMs;
  const repoPath = `/repos/${options.owner}/${options.repo}`;
  const found: Leftover[] = [];
  const old = (createdMs: number): boolean => Number.isFinite(createdMs) && createdMs <= cutoff;

  // Pull requests, before the branches they sit on.
  for (const pr of await listAll(client, "manage_prs", { action: "list", state: "open" })) {
    const tag = TAGGED_TITLE.exec(text(pr.title))?.[1];
    if (!tag || !old(tagTime(tag))) continue;
    const number = String(pr.number);
    found.push({
      kind: "pull-request",
      id: `#${number}`,
      title: text(pr.title),
      ageMs: now - tagTime(tag),
      remove: () =>
        viaProduct(client, "manage_prs", {
          action: "update",
          pullNumber: Number(pr.number),
          state: "closed",
        }),
    });
  }

  for (const branch of await listAll(client, "manage_branches", { action: "list_branches" })) {
    const name = text(branch.name);
    const tag = SEED_BRANCH.exec(name)?.[1];
    if (!tag || !old(tagTime(tag))) continue;
    found.push({
      kind: "branch",
      id: name,
      title: name,
      ageMs: now - tagTime(tag),
      remove: () =>
        runRestCleanup({ method: "DELETE", path: `${repoPath}/git/refs/heads/${name}` }),
    });
  }

  const staleLabels: Array<{ name: string; ageMs: number }> = [];
  for (const label of await listAll(client, "manage_labels", { action: "list" })) {
    const name = text(label.name);
    const tag = SEED_LABEL.exec(name)?.[1];
    if (tag && old(tagTime(tag))) staleLabels.push({ name, ageMs: now - tagTime(tag) });
  }

  // Open issues of old runs: by their run label, or by the run tag in the title once an earlier
  // cleanup deleted the label.
  const closeIssue = (issue: Record<string, unknown>, ageMs: number): Leftover => {
    const number = String(issue.number);
    return {
      kind: "issue",
      id: `#${number}`,
      title: text(issue.title),
      ageMs,
      remove: () =>
        viaProduct(client, "manage_issues", {
          action: "update",
          issueId: number,
          status: "closed",
        }),
    };
  };
  const seenIssues = new Set<string>();
  for (const label of staleLabels) {
    const issues = await listAll(client, "manage_issues", {
      action: "list",
      status: "open",
      labels: [label.name],
    });
    for (const issue of issues) {
      seenIssues.add(String(issue.number));
      found.push(closeIssue(issue, label.ageMs));
    }
  }
  for (const issue of await listAll(client, "manage_issues", { action: "list", status: "open" })) {
    const tag = TAGGED_TITLE.exec(text(issue.title))?.[1];
    if (!tag || !old(tagTime(tag)) || seenIssues.has(String(issue.number))) continue;
    found.push(closeIssue(issue, now - tagTime(tag)));
  }

  // Milestones are repo-wide: an old run's milestone due soon is the "nearest-due release" of
  // every later run's briefs.
  for (const milestone of await listAll(client, "manage_milestones", {
    action: "list",
    status: "all",
  })) {
    const tag = TAGGED_TITLE.exec(text(milestone.title))?.[1];
    if (!tag || !old(tagTime(tag))) continue;
    const milestoneId = String(milestone.number);
    found.push({
      kind: "milestone",
      id: `#${milestoneId}`,
      title: text(milestone.title),
      ageMs: now - tagTime(tag),
      remove: () =>
        viaProduct(
          client,
          "manage_milestones",
          { action: "delete", milestoneId },
          { action: "delete", milestoneId, dryRun: true }
        ),
    });
  }

  for (const agent of await listAll(client, "agent_manage", { action: "list" })) {
    const name = text(agent.name);
    const tag = SEED_AGENT.exec(name)?.[1];
    if (!tag || !old(tagTime(tag))) continue;
    const agentId = text(agent.id);
    found.push({
      kind: "agent",
      id: agentId,
      title: name,
      ageMs: now - tagTime(tag),
      remove: async () => {
        await endHeldClaim(client, agentId);
        return viaProduct(
          client,
          "agent_manage",
          { action: "deregister", agentId },
          { action: "deregister", agentId, dryRun: true }
        );
      },
    });
  }

  for (const project of await listAll(client, "manage_project", {
    action: "list",
    status: "all",
    view: "detail",
  })) {
    const title = text(project.title);
    const tag = TAGGED_TITLE.exec(title)?.[1];
    if (!tag && !E2E_FAMILY.test(title)) continue;
    const createdMs = Date.parse(text(project.createdAt));
    const at = Number.isFinite(createdMs) ? createdMs : tag ? tagTime(tag) : Number.NaN;
    if (!old(at)) continue;
    const projectId = text(project.id);
    found.push({
      kind: "project",
      id: `#${String(project.number)} ${projectId}`,
      title,
      ageMs: now - at,
      remove: () =>
        viaProduct(
          client,
          "manage_project",
          { action: "delete", projectId },
          { action: "delete", projectId, dryRun: true }
        ),
    });
  }

  for (const label of staleLabels) {
    found.push({
      kind: "label",
      id: label.name,
      title: label.name,
      ageMs: label.ageMs,
      remove: () =>
        runRestCleanup({
          method: "DELETE",
          path: `${repoPath}/labels/${encodeURIComponent(label.name)}`,
        }),
    });
  }

  // Team policy overrides a killed run left (sentinel values only the seed sets). They carry no
  // age, so only `--older-than 0m` (nothing is live) proves them old: a run still going holds
  // them, and the next run's preflight replays a killed run's guard anyway.
  const policy =
    options.olderThanMs === 0
      ? (await client.call("system", { action: "policy" })).data
      : undefined;
  const overrides = isRecord(policy) ? seedPolicyOverrides(policy) : undefined;
  if (overrides) {
    found.push({
      kind: "policy",
      id: "team ops policy",
      title: overrides.described.join(", "),
      ageMs: 0,
      remove: async () => {
        await resetSeedPolicyOverrides(client);
        return "cleaned";
      },
    });
  }

  let failed = 0;
  if (options.apply) {
    for (const item of found) {
      try {
        item.result = await item.remove();
      } catch (error) {
        failed += 1;
        item.result = `FAILED: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }
  return { found, failed };
}

/** The table `sweep` prints: kind, id, title, age (and the outcome once applied). */
export function sweepTable(found: readonly Leftover[], applied: boolean): string {
  const rows = found.map((f) => [
    f.kind,
    f.id,
    f.title.length > 60 ? `${f.title.slice(0, 57)}...` : f.title,
    formatAge(f.ageMs),
    ...(applied ? [f.result ?? ""] : []),
  ]);
  const header = ["kind", "id", "title", "age", ...(applied ? ["result"] : [])];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}
