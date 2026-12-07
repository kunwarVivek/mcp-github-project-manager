import { isRecord, type Json, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need } from "../state";

/**
 * Shared fixtures for the agent-loop journeys (orchestrator, worker, reviewer).
 *
 * The agent registry is repo-wide and holds agents from every past run, and the
 * claiming pool is the seed project's open items. A journey therefore never
 * touches a pool it does not own: it registers its own agents (named with the
 * run id), files its own task issues under a label unique to the journey, and
 * claims with `labels: [thatLabel]` scoped to the seed project. Everything it
 * creates is recorded in the manifest and torn down at the end.
 */

export function str(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`expected ${what} to be a non-empty string, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function int(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`expected ${what} to be an integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function rec(value: unknown, what: string): Json {
  if (!isRecord(value)) {
    throw new Error(
      `expected ${what} to be an object, got ${JSON.stringify(value)?.slice(0, 300)}`
    );
  }
  return value;
}

/** A list answer may be a bare array or wrapped under one of `keys`. */
export function listOf(data: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of keys) {
      const inner = data[key];
      if (Array.isArray(inner)) return inner;
    }
  }
  throw new Error(
    `expected a list${keys.length ? ` (or {${keys.join("|")}})` : ""}, got ${JSON.stringify(data)?.slice(0, 300)}`
  );
}

/**
 * What a call told the caller. The product reports a refusal either as a typed
 * tool error or as `{success:false, message}`; a role cares about the verdict,
 * not which of the two carried it.
 */
export interface Verdict {
  success: boolean;
  message: string;
  /** Error code when the refusal came as a typed tool error. */
  code?: string;
  data: Json;
}

export async function verdict(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Verdict> {
  try {
    const { data } = await ctx.client.call(tool, args);
    const body = isRecord(data) ? data : {};
    const message = typeof body.message === "string" ? body.message : "";
    return { success: body.success !== false, message, data: body };
  } catch (error) {
    if (!(error instanceof SeedToolError)) throw error;
    return { success: false, message: error.message, code: error.code, data: {} };
  }
}

/** A call that must succeed; its payload as an object. */
export async function ok(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Json> {
  const v = await verdict(ctx, tool, args);
  if (!v.success) {
    throw new Error(
      `${tool}/${String(args.action)} was refused${v.code ? ` [${v.code}]` : ""}: ${v.message}`
    );
  }
  return v.data;
}

/**
 * A call that must succeed; its payload untouched. Use for list reads: `ok`
 * coerces the payload to an object, which turns a bare array into `{}`.
 */
export async function okRaw(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const { data } = await ctx.client.call(tool, args);
  if (isRecord(data) && data.success === false) {
    throw new Error(
      `${tool}/${String(args.action)} was refused: ${typeof data.message === "string" ? data.message : ""}`
    );
  }
  return data;
}

export interface AgentHandle {
  agentId: string;
  name: string;
  role: string;
}

export async function registerAgent(
  ctx: SeedContext,
  journey: string,
  key: string,
  role: "engineer" | "reviewer",
  options: { budgetTokens?: number } = {}
): Promise<AgentHandle> {
  const name = `${journey}-${key}-${ctx.runId}`;
  const agent = rec(
    (
      await ctx.client.call("agent_work", {
        action: "register",
        name,
        role,
        runtime: "claude-code",
        capabilities: ["typescript", "testing"],
        ...(options.budgetTokens ? { budgetTokens: options.budgetTokens } : {}),
      })
    ).data,
    `register ${name}`
  );
  const handle = { agentId: str(agent.id, `${name} id`), name, role };
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "agent",
    id: handle.agentId,
    cleanup: { tool: "agent_manage", args: { action: "deregister", agentId: handle.agentId } },
  });
  return handle;
}

export interface TaskFixture {
  number: number;
  nodeId: string;
  title: string;
  itemId: string;
}

/** Creates the label when absent; a 422 "already exists" is success. */
export async function ensureLabel(ctx: SeedContext, name: string, description: string) {
  try {
    await ctx.client.call("manage_labels", {
      action: "create",
      name,
      color: "ededed",
      description,
    });
  } catch (error) {
    if (!(error instanceof SeedToolError) || !/already.?exist|422/i.test(error.message)) {
      throw error;
    }
  }
  ctx.manifest.record({ domain: "journeys", kind: "label", id: name });
}

export const ACCEPTANCE = [
  "Refund request over the limit is rejected with a typed error",
  "Replaying the same idempotency key never refunds twice",
  "Behaviour is covered by tests",
];

export function bodyWithCriteria(summary: string, criteria: readonly string[] = ACCEPTANCE) {
  return `${summary}\n\n## Acceptance Criteria\n${criteria.map((c) => `- [ ] ${c}`).join("\n")}`;
}

/** Creates a tagged issue (no project membership yet). */
export async function createIssue(
  ctx: SeedContext,
  journey: string,
  step: string,
  title: string,
  body: string,
  labels: string[]
): Promise<{ number: number; nodeId: string; title: string }> {
  const created = rec(
    (
      await ctx.client.call("manage_issues", {
        action: "create",
        title: tagged(ctx, title),
        description: `${body}\n\nSeed run: ${ctx.runId} (journey ${journey})`,
        labels: [need(ctx.shared, "labels.runTag"), ...labels],
        idempotencyKey: stepKey(ctx, `${journey}-${step}`),
      })
    ).data,
    `create ${step}`
  );
  const issue = {
    number: int(created.number, `${step} number`),
    nodeId: str(created.id, `${step} node id`),
    title: str(created.title, `${step} title`),
  };
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "issue",
    id: issue.nodeId,
    number: issue.number,
    nodeId: issue.nodeId,
    cleanup: {
      tool: "manage_issues",
      args: { action: "update", issueId: String(issue.number), status: "closed" },
    },
  });
  return issue;
}

/** Puts issues on the seed project, serially, then waits until the listing shows them. */
export async function addToProject(
  ctx: SeedContext,
  journey: string,
  issues: { number: number; nodeId: string; title: string }[]
): Promise<TaskFixture[]> {
  const projectId = need(ctx.shared, "project.id");
  const out: TaskFixture[] = [];
  for (const issue of issues) {
    const added = rec(
      (
        await ctx.client.call("manage_project", {
          action: "add_item",
          projectId,
          contentId: issue.nodeId,
          contentType: "issue",
        })
      ).data,
      `add_item #${issue.number}`
    );
    const itemId = str(added.id, `item id of #${issue.number}`);
    ctx.manifest.record({
      domain: `journey:${journey}`,
      kind: "project-item",
      id: itemId,
      number: issue.number,
      nodeId: itemId,
    });
    out.push({ ...issue, itemId });
  }
  // The project item listing lags the write by a few seconds.
  const wanted = new Set(out.map((i) => i.nodeId));
  await pollUntil(
    "project item listing shows the journey's fixtures",
    async () => {
      const { data } = await ctx.client.call("manage_project", {
        action: "list_items",
        projectId,
        limit: 100,
      });
      return new Set(
        listOf(data, "items").flatMap((item) => {
          const contentId = isRecord(item) ? item.contentId : undefined;
          return typeof contentId === "string" ? [contentId] : [];
        })
      );
    },
    (seen) => [...wanted].every((n) => seen.has(n)),
    { initialDelayMs: 3_000 }
  );
  return out;
}

/** The registry record of one agent, read through the product. */
export async function agentRecord(ctx: SeedContext, agentId: string): Promise<Json | undefined> {
  const { data } = await ctx.client.call("agent_manage", { action: "list" });
  return listOf(data, "agents")
    .map((a, i) => rec(a, `agents[${i}]`))
    .find((a) => a.id === agentId);
}

/** Best-effort teardown: releases claims, deregisters agents, closes issues. Never throws. */
export async function teardown(
  ctx: SeedContext,
  claims: { agentId: string; taskId: string }[],
  agentIds: string[],
  issueNumbers: number[]
): Promise<void> {
  for (const c of claims) {
    await verdict(ctx, "agent_work", {
      action: "release_task",
      agentId: c.agentId,
      taskId: c.taskId,
      reason: "journey teardown",
    }).catch(() => undefined);
  }
  for (const agentId of agentIds) {
    await verdict(ctx, "agent_manage", { action: "deregister", agentId }).catch(() => undefined);
  }
  for (const n of issueNumbers) {
    await verdict(ctx, "manage_issues", {
      action: "update",
      issueId: String(n),
      status: "closed",
    }).catch(() => undefined);
  }
}
