import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { guardPolicy, type PolicyGuard } from "../runtime/policy";
import { pollUntil, tagged } from "../runtime/util";
import {
  act,
  addToProject,
  bodyWithCriteria,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
  listAll,
  type NextAction,
  rec,
  str,
  type TaskFixture,
} from "./support";

/**
 * Helpers of the resilience journeys (crash-resume, fleet-race-xproc, budget-holder, review-gate,
 * insight-lifecycle, insight-preventive, history-trends): separate server processes standing in
 * for separate worker machines, the team policy knobs they turn, and small fixture builders.
 */

/** A server process of its own (own cache directory, so nothing is shared but GitHub). */
export interface Worker {
  client: SeedClient;
  /** The journey context bound to this process: every helper that takes a ctx talks through it. */
  ctx: SeedContext;
  dir: string;
}

/** Starts a sibling server process with a fresh, empty cache directory and audit log. */
export async function startWorker(
  ctx: SeedContext,
  env: Record<string, string> = {}
): Promise<Worker> {
  const dir = mkdtempSync(join(tmpdir(), "seed-worker-"));
  const client = await ctx.client.sibling({
    CACHE_DIRECTORY: join(dir, "cache"),
    AUDIT_LOG_PATH: join(dir, "mutations.jsonl"),
    ...env,
  });
  return { client, ctx: { ...ctx, client }, dir };
}

/** Closes every worker (a killed one is already gone) and removes its scratch directory. Never throws. */
export async function stopWorkers(workers: readonly Worker[]): Promise<void> {
  for (const w of workers) {
    await w.client.close().catch(() => undefined);
    rmSync(w.dir, { recursive: true, force: true });
  }
}

/** The tools a worker-preset connection lists (src/infrastructure/tools/compound/tool-presets.ts). */
export const WORKER_PRESET_TOOLS: readonly string[] = [
  "agent_work",
  "insights",
  "manage_issues",
  "manage_prs",
  "discover_tools",
];

/** Preset of each insight role (an EM works from the orchestrator's toolbox). */
const ROLE_PRESET_TOOLS: Record<string, readonly string[]> = {
  worker: WORKER_PRESET_TOOLS,
  reviewer: ["agent_work", "manage_prs", "insights", "discover_tools"],
  orchestrator: [
    "agent_work",
    "agent_manage",
    "insights",
    "manage_issues",
    "manage_sprints",
    "discover_tools",
    "system",
  ],
  em: [
    "agent_work",
    "agent_manage",
    "insights",
    "manage_issues",
    "manage_sprints",
    "discover_tools",
    "system",
  ],
  pm: [
    "insights",
    "analytics",
    "manage_project",
    "manage_issues",
    "manage_milestones",
    "manage_sprints",
    "manage_labels",
    "manage_releases",
    "manage_status_updates",
    "ai_generate",
    "ai_analyze",
    "ai_plan",
    "discover_tools",
  ],
  exec: [
    "insights",
    "analytics",
    "manage_milestones",
    "manage_sprints",
    "manage_releases",
    "manage_status_updates",
    "ai_plan",
    "discover_tools",
  ],
};

/** Whether `role`'s tool preset lists `tool`. */
export function roleCanCall(role: string, tool: string): boolean {
  return (ROLE_PRESET_TOOLS[role] ?? []).includes(tool);
}

/** Whether some addressed role can send this call from its own preset. */
export function anyRoleCanCall(roles: readonly string[], action: NextAction): boolean {
  return roles.some((role) => roleCanCall(role, action.tool));
}

export interface TeamPolicy {
  /** `stale.perRole.engineer` in minutes; undefined when no override is stored. */
  engineerLimit: number | undefined;
  reviewerRoleRequired: boolean;
}

/** The team policy fields these journeys turn, as `system policy` reports them. */
export async function readTeamPolicy(ctx: SeedContext): Promise<TeamPolicy> {
  const report = await entity(ctx, "system", { action: "policy" });
  const stale = rec(rec(report.stale, "policy.stale").insightsAndBriefs, "insightsAndBriefs");
  const engineer = rec(stale.perRole, "perRole").engineer;
  const workLoop = rec(rec(report.team, "policy.team").workLoop, "workLoop");
  return {
    engineerLimit: typeof engineer === "number" ? engineer : undefined,
    reviewerRoleRequired: workLoop.reviewerRoleRequired === true,
  };
}

/** The `update_policy` fields that put the policy back to what `readTeamPolicy` found. */
function teamPolicyRestore(original: TeamPolicy): Record<string, unknown> {
  return {
    stale: { perRole: { engineer: original.engineerLimit ?? null } },
    workLoop: { reviewerRoleRequired: original.reviewerRoleRequired },
  };
}

/**
 * Reads the team policy a journey is about to turn and records its restore in the manifest
 * first (write-ahead), so a killed run is put right by `cleanup`.
 */
export async function guardTeamPolicy(
  ctx: SeedContext,
  journey: string
): Promise<{ original: TeamPolicy; guard: PolicyGuard }> {
  const original = await readTeamPolicy(ctx);
  return { original, guard: guardPolicy(ctx.manifest, journey, teamPolicyRestore(original)) };
}

/**
 * Puts the stored policy fields back to what `readTeamPolicy` found and releases the guard once
 * the put-back is confirmed (otherwise `cleanup` still restores it). A mid-journey put-back passes
 * no guard: the journey may turn the policy again. Never throws.
 */
export async function restoreTeamPolicy(
  ctx: SeedContext,
  original: TeamPolicy,
  guard?: PolicyGuard
): Promise<void> {
  const done = await ctx.client
    .invoke("system", { action: "update_policy", ...teamPolicyRestore(original) })
    .then(
      (reply) => !reply.isError,
      () => false
    );
  if (done) guard?.release();
}

/** Tasks in their own label pool, on the seed board; the caller records the numbers for teardown. */
export async function makePool(
  ctx: SeedContext,
  journey: string,
  label: string,
  tasks: readonly { step: string; title: string }[]
): Promise<TaskFixture[]> {
  await ensureLabel(ctx, label, `Seed journey ${journey}, run ${ctx.runId}`);
  const issues = [];
  for (const task of tasks) {
    issues.push(
      await createIssue(
        ctx,
        journey,
        task.step,
        task.title,
        bodyWithCriteria("Resilience journey fixture."),
        [label]
      )
    );
  }
  return addToProject(ctx, journey, issues);
}

/** `checkout_task` from one label pool of the seed board. */
export function poolCheckout(projectId: string, label: string, agentId: string) {
  return {
    action: "checkout_task",
    agentId,
    projectId,
    labels: [label],
    strategy: "oldest_first",
  };
}

/** A heartbeat on a held task (a live agent's pulse). */
export function beat(ctx: SeedContext, agentId: string, taskId: string, progress = 50) {
  return act(ctx, "agent_work", {
    action: "heartbeat",
    agentId,
    status: "working",
    taskId,
    progress,
  });
}

export interface HttpReply {
  status: number;
  /** The parsed JSON body; undefined when the body is not JSON. */
  json: unknown;
  text: string;
}

/** One authenticated JSON request to a sibling's HTTP listener. */
export async function httpJson(
  url: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<HttpReply> {
  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

/**
 * A project of the journey's own (title carries the run id), with the agent fields set up and a
 * cleanup entry; its digest then reflects only the fixtures the journey puts on it.
 */
export async function createJourneyProject(
  ctx: SeedContext,
  journey: string,
  title: string
): Promise<string> {
  const created = dataOf(
    await act(ctx, "manage_project", {
      action: "create",
      title: tagged(ctx, title),
      description: `Fixtures for the ${journey} journey, seed ${ctx.runId}`,
    }),
    "manage_project/create"
  );
  const projectId = str(created.id, "project id");
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "project",
    id: projectId,
    cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
  });
  await act(ctx, "agent_manage", { action: "setup_fields", projectId });
  return projectId;
}

/** Puts issues on a project of the journey's own; returns the project item id of each issue number. */
export async function addIssuesToProject(
  ctx: SeedContext,
  journey: string,
  projectId: string,
  issues: readonly { number: number; nodeId: string }[]
): Promise<Map<number, string>> {
  const itemIds = new Map<number, string>();
  for (const issue of issues) {
    const added = dataOf(
      await act(ctx, "manage_project", {
        action: "add_item",
        projectId,
        contentId: issue.nodeId,
        contentType: "issue",
      }),
      `add_item #${issue.number}`
    );
    const itemId = str(added.id, `item id of #${issue.number}`);
    itemIds.set(issue.number, itemId);
    ctx.manifest.record({
      domain: `journey:${journey}`,
      kind: "project-item",
      id: itemId,
      number: issue.number,
      nodeId: itemId,
    });
  }
  const wanted = new Set(issues.map((i) => i.nodeId));
  await pollUntil(
    "the project lists every fixture",
    async () => {
      const { items } = await listAll(ctx, "manage_project", {
        action: "list_items",
        projectId,
        limit: 100,
      });
      return new Set(
        items.flatMap((item) => (typeof item.contentId === "string" ? [item.contentId] : []))
      );
    },
    (seen) => [...wanted].every((n) => seen.has(n)),
    { initialDelayMs: 3_000 }
  );
  return itemIds;
}

/** A tagged issue with acceptance criteria, filed through the product and recorded for cleanup. */
export async function fixtureIssue(
  ctx: SeedContext,
  journey: string,
  step: string,
  title: string,
  labels: string[] = [],
  extra: Record<string, unknown> = {}
): Promise<{ number: number; nodeId: string; title: string }> {
  return createIssue(
    ctx,
    journey,
    step,
    title,
    bodyWithCriteria("Resilience journey fixture."),
    labels,
    extra
  );
}
