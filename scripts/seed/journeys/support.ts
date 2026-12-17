import { isRecord, type Json, type RawReply, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { guardPolicy, type PolicyGuard, type PolicyPatch } from "../runtime/policy";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need } from "../state";

/**
 * Shared fixtures and the response-contract-v2 helper layer (ADR-013) of the
 * seed: domains and journeys read every tool answer through these.
 *
 * - `entity(...)`      a `get`-style answer: the entity itself, an error when missing.
 * - `listItems(data)`  the items of a `ListResult`, after checking its envelope.
 * - `listAll(...)`     every page of a list action, proving the walk never repeats an item.
 * - `outcome(reply)`   an `ActionOutcome` {ok, code?, data, failures, nextActions}.
 * - `act(...)`         a write that must succeed: an `ok:false` outcome FAILS the step.
 * - `expectCode(...)`  a refusal the step expects, with its stable code.
 * - `checkNextActions` every recommended call is valid for the tool's published spec,
 *                      and the read ones are executed.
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

export function arr(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected ${what} to be an array, got ${JSON.stringify(value)?.slice(0, 300)}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

/** A read that returns the entity itself (`get`, health, briefs): must not be an error result. */
export async function entity(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Json> {
  const { data } = await ctx.client.call(tool, args);
  return rec(data, `${tool}/${String(args.action)}`);
}

// ---------------------------------------------------------------------------
// Lists (ListResult)
// ---------------------------------------------------------------------------

export interface Page {
  items: Json[];
  total?: number;
  hasMore: boolean;
  nextCursor?: string;
  truncated: boolean;
  view: string;
}

/** Parses a `ListResult` envelope and enforces its invariants (ADR-013). */
export function listPage(data: unknown, what = "list"): Page {
  const body = rec(data, what);
  const items = arr(body.items, `${what}.items`).map((item, i) => rec(item, `${what}.items[${i}]`));
  const info = rec(body.pageInfo, `${what}.pageInfo`);
  if (typeof info.hasMore !== "boolean")
    throw new Error(`${what}.pageInfo.hasMore is not a boolean`);
  if (typeof body.truncated !== "boolean") throw new Error(`${what}.truncated is not a boolean`);
  if (body.view !== "summary" && body.view !== "detail") {
    throw new Error(`${what}.view should be summary|detail, got ${JSON.stringify(body.view)}`);
  }
  const nextCursor =
    info.nextCursor === undefined ? undefined : str(info.nextCursor, `${what}.nextCursor`);
  if (nextCursor !== undefined && !info.hasMore) {
    throw new Error(`${what}: a nextCursor is offered but hasMore is false`);
  }
  if (info.hasMore && nextCursor === undefined && body.truncated !== true) {
    throw new Error(`${what}: hasMore without a cursor must say truncated`);
  }
  const total = body.total === undefined ? undefined : int(body.total, `${what}.total`);
  if (total !== undefined && total < items.length) {
    throw new Error(`${what}: total ${total} is below the ${items.length} items returned`);
  }
  if (total !== undefined && total > items.length && !info.hasMore && !body.truncated) {
    throw new Error(
      `${what}: total ${total} exceeds ${items.length} items yet the result claims to be complete`
    );
  }
  return {
    items,
    ...(total !== undefined ? { total } : {}),
    hasMore: info.hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    truncated: body.truncated,
    view: body.view,
  };
}

/** The items of one `ListResult` payload. */
export function listItems(data: unknown, what = "list"): Json[] {
  return listPage(data, what).items;
}

export interface Walk {
  items: Json[];
  pages: number;
  total?: number;
}

/**
 * Every page of a list action, following `pageInfo.nextCursor`. Fails when a
 * page repeats an item of an earlier page, when the cursor does not advance, or
 * when `hasMore` is true without a cursor (an unreachable remainder).
 */
export async function listAll(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>,
  options: { maxPages?: number } = {}
): Promise<Walk> {
  const what = `${tool}/${String(args.action)}`;
  const maxPages = options.maxPages ?? 25;
  const seen = new Set<string>();
  const items: Json[] = [];
  let cursor: string | undefined;
  let total: number | undefined;
  for (let pages = 1; pages <= maxPages; pages++) {
    const { data } = await ctx.client.call(tool, cursor ? { ...args, cursor } : args);
    const page = listPage(data, `${what} page ${pages}`);
    total = page.total ?? total;
    for (const item of page.items) {
      const key = JSON.stringify(item);
      if (seen.has(key)) {
        throw new Error(
          `${what} page ${pages} repeats an item of an earlier page: ${key.slice(0, 200)}`
        );
      }
      seen.add(key);
      items.push(item);
    }
    if (!page.hasMore) return { items, pages, ...(total !== undefined ? { total } : {}) };
    if (page.nextCursor === undefined) {
      throw new Error(`${what} page ${pages}: hasMore is true but there is no nextCursor`);
    }
    if (page.nextCursor === cursor) throw new Error(`${what}: the cursor did not advance`);
    cursor = page.nextCursor;
  }
  throw new Error(`${what}: more than ${maxPages} pages`);
}

// ---------------------------------------------------------------------------
// Outcomes (ActionOutcome) and refusals
// ---------------------------------------------------------------------------

export interface NextAction {
  tool: string;
  args: Json;
  effect: "read" | "write" | "destructive";
  reason: string;
}

export interface Failure {
  target: string;
  reason: string;
}

export interface Outcome {
  tool: string;
  action: string;
  ok: boolean;
  /** Stable code of an `ok:false` outcome. */
  code?: string;
  data: unknown;
  state?: Json;
  failures: Failure[];
  nextActions: NextAction[];
  /** The explanation: `data.message`, else `state.message`, else the error text. */
  message: string;
}

/** A write that was refused although the step needed it to succeed. */
export class StepRefused extends Error {
  readonly code: string;
  readonly outcome: Outcome;

  constructor(outcome: Outcome) {
    super(
      `${outcome.tool}/${outcome.action} was refused [${outcome.code ?? "unknown"}]: ${outcome.message}${
        outcome.failures.length > 0
          ? ` (failures: ${outcome.failures.map((f) => `${f.target}: ${f.reason}`).join("; ")})`
          : ""
      }`
    );
    this.name = "StepRefused";
    this.code = outcome.code ?? "unknown";
    this.outcome = outcome;
  }
}

function toNextAction(value: unknown, what: string): NextAction {
  const na = rec(value, what);
  const args = rec(na.args, `${what}.args`);
  // `discover_tools` is the one tool without an action discriminator (its `action` is a filter).
  if (na.tool !== "discover_tools" && typeof args.action !== "string") {
    throw new Error(`${what}.args has no action`);
  }
  if (na.effect !== "read" && na.effect !== "write" && na.effect !== "destructive") {
    throw new Error(
      `${what}.effect should be read|write|destructive, got ${JSON.stringify(na.effect)}`
    );
  }
  return {
    tool: str(na.tool, `${what}.tool`),
    args,
    effect: na.effect,
    reason: str(na.reason, `${what}.reason`),
  };
}

export function parseNextActions(value: unknown, what: string): NextAction[] {
  return arr(value, what).map((na, i) => toNextAction(na, `${what}[${i}]`));
}

function messageOf(data: unknown, state: Json | undefined, fallback: string): string {
  if (isRecord(data) && typeof data.message === "string") return data.message;
  if (state && typeof state.message === "string") return state.message;
  return fallback;
}

/**
 * The `ActionOutcome` of a reply. A refusal (`ok:false`) is returned, not
 * thrown: the caller decides whether it is the step's failure or its subject.
 * An error result that is not an outcome (invalid arguments, AI unavailable,
 * policy denied) comes back as `ok:false` with its `_meta.error.code`. A
 * successful result that is not an outcome, or an outcome that breaks the
 * contract (`ok:true` with a code, `ok:false` without one), throws.
 */
export function outcome(res: RawReply): Outcome {
  const base = { tool: res.tool, action: res.action };
  const body = res.body;
  if (isRecord(body) && typeof body.ok === "boolean") {
    const state = isRecord(body.state) ? body.state : undefined;
    const failures = Array.isArray(body.failures)
      ? body.failures.map((f, i) => {
          const failure = rec(f, `failures[${i}]`);
          return {
            target: str(failure.target, "failure.target"),
            reason: str(failure.reason, "failure.reason"),
          };
        })
      : [];
    const code = typeof body.code === "string" ? body.code : undefined;
    if (body.ok && code !== undefined) {
      throw new Error(`${res.tool}/${res.action}: ok:true must not carry a code (got ${code})`);
    }
    if (!body.ok && code === undefined) {
      throw new Error(`${res.tool}/${res.action}: ok:false must carry a stable code`);
    }
    if (body.ok && failures.length > 0) {
      throw new Error(`${res.tool}/${res.action}: ok:true must not list failures`);
    }
    if (!body.ok && !res.isError) {
      throw new Error(
        `${res.tool}/${res.action}: ok:false must be flagged isError by the dispatcher`
      );
    }
    return {
      ...base,
      ok: body.ok,
      ...(code !== undefined ? { code } : {}),
      data: body.data,
      ...(state ? { state } : {}),
      failures,
      nextActions: parseNextActions(
        body.nextActions ?? [],
        `${res.tool}/${res.action} nextActions`
      ),
      message: messageOf(body.data, state, res.message),
    };
  }
  if (res.isError) {
    return {
      ...base,
      ok: false,
      code: res.code ?? "unknown",
      data: body,
      failures: [],
      nextActions: [],
      message: res.message,
    };
  }
  throw new Error(
    `${res.tool}/${res.action} should answer with an ActionOutcome {ok, nextActions, ...}, got ${JSON.stringify(body)?.slice(0, 300)}`
  );
}

/** Sends a call and returns the raw reply (error results included). */
export function send(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<RawReply> {
  return ctx.client.invoke(tool, args);
}

/** A read that answers a bare report (not an ActionOutcome); an error result fails the step. */
export async function report(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Json> {
  const { data } = await ctx.client.call(tool, args);
  return rec(data, `${tool}/${String(args.action)} report`);
}

/** A write that must succeed: an `ok:false` outcome (or any error result) fails the step. */
export async function act(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Outcome> {
  const result = outcome(await send(ctx, tool, args));
  if (!result.ok) throw new StepRefused(result);
  return result;
}

/**
 * Opens a journey's guard over the team policy (`guardPolicy`) from a fresh `system policy` read.
 * The journey's first step: nothing may write the policy before it.
 */
export async function guardTeamPolicy(ctx: SeedContext, journey: string): Promise<PolicyGuard> {
  return guardPolicy(ctx.manifest, journey, await entity(ctx, "system", { action: "policy" }));
}

/**
 * `system/update_policy` through the journey's guard, as a write that must succeed (`act`). The
 * fields are recorded in the manifest BEFORE the call, so a kill between the two still leaves
 * their restore to cleanup. Every team policy write of a journey goes through here.
 */
export async function setPolicy(
  ctx: SeedContext,
  guard: PolicyGuard,
  patch: PolicyPatch
): Promise<Outcome> {
  guard.record(patch);
  return act(ctx, "system", { action: "update_policy", ...patch });
}

/** A call the step expects to be refused with `code` (an `ok:false` outcome or an error result). */
export async function expectRefusal(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>,
  code: string
): Promise<Outcome> {
  return expectCode(await send(ctx, tool, args), code);
}

/** Asserts a reply is the refusal `code`; returns its outcome for further assertions. */
export function expectCode(res: RawReply, code: string): Outcome {
  const result = outcome(res);
  if (result.ok) {
    throw new Error(
      `${res.tool}/${res.action} should have been refused with ${code} but succeeded`
    );
  }
  if (result.code !== code) {
    throw new Error(
      `${res.tool}/${res.action} should have been refused with ${code}, got ${result.code}: ${result.message.slice(0, 300)}`
    );
  }
  return result;
}

/** The data of an outcome as an object. */
export function dataOf(result: Outcome, what?: string): Json {
  return rec(result.data, what ?? `${result.tool}/${result.action} data`);
}

// ---------------------------------------------------------------------------
// Next actions: callable, spec-valid recommendations
// ---------------------------------------------------------------------------

interface ActionDetail {
  effect: string;
  required: string[];
  optional: string[];
}

const catalogs = new WeakMap<SeedContext, Promise<Map<string, ActionDetail>>>();

/** `tool.action` -> published effect and parameters, from `discover_tools`. */
async function loadCatalog(ctx: SeedContext): Promise<Map<string, ActionDetail>> {
  let cached = catalogs.get(ctx);
  if (!cached) {
    cached = (async () => {
      const { data } = await ctx.client.call("discover_tools", {});
      const map = new Map<string, ActionDetail>();
      for (const domain of Object.keys(rec(data, "discover_tools"))) {
        if (domain === "aiStatus" || domain === "hint") continue;
        // The overview is slim; one entry's full detail comes from asking for its domain.
        const full = await ctx.client.call("discover_tools", { domain });
        const e = rec(full.data, `catalog.${domain}`);
        const tools = str(e.tool, `catalog.${domain}.tool`)
          .split("/")
          .map((t) => t.trim());
        for (const detail of arr(e.actionDetails, `catalog.${domain}.actionDetails`)) {
          const d = rec(detail, `catalog.${domain} action`);
          const spec: ActionDetail = {
            effect: str(d.effect, "effect"),
            required: arr(d.required, "required").map(String),
            optional: arr(d.optional, "optional").map(String),
          };
          // Action names are unique within a domain, so every tool of it can map the action.
          for (const tool of tools) map.set(`${tool}.${str(d.action, "action")}`, spec);
        }
      }
      return map;
    })();
    catalogs.set(ctx, cached);
  }
  return cached;
}

export interface ExecutedAction {
  action: NextAction;
  reply: RawReply;
}

/**
 * Proves recommended calls are callable. Every action must name a published
 * tool action, carry its declared effect, send only declared parameters and all
 * the required ones; the `read` ones are then executed and must not fail
 * (a recommendation that errors when an agent follows it is a product defect).
 * Write and destructive ones are validated against the spec only: running them
 * is the step's decision. Returns the executed reads.
 */
export async function checkNextActions(
  ctx: SeedContext,
  actions: readonly NextAction[],
  what: string,
  options: { execute?: boolean } = {}
): Promise<ExecutedAction[]> {
  const catalog = await loadCatalog(ctx);
  const executed: ExecutedAction[] = [];
  for (const [i, na] of actions.entries()) {
    if (na.tool === "discover_tools") {
      // The way to a tool outside the caller's preset: no action discriminator, its own filters.
      const label = `${what} nextActions[${i}] discover_tools`;
      const filters = ["domain", "tool", "action", "query"];
      const unknown = Object.keys(na.args).filter((k) => !filters.includes(k));
      if (unknown.length > 0) {
        throw new Error(
          `${label}: sends parameters discover_tools does not take: ${unknown.join(", ")}`
        );
      }
      if (na.effect !== "read") throw new Error(`${label}: effect ${na.effect} but it is a read`);
      if (
        typeof na.args.tool === "string" &&
        ![...catalog.keys()].some((k) => k.startsWith(`${na.args.tool}.`))
      ) {
        throw new Error(`${label}: names a tool that is not published: ${na.args.tool}`);
      }
      if (options.execute !== false) {
        const reply = await send(ctx, na.tool, na.args);
        if (reply.isError) {
          throw new Error(
            `${label}: following the recommendation fails [${reply.code}]: ${reply.message.slice(0, 300)}`
          );
        }
        executed.push({ action: na, reply });
      }
      continue;
    }
    const label = `${what} nextActions[${i}] ${na.tool}.${String(na.args.action)}`;
    const spec = catalog.get(`${na.tool}.${String(na.args.action)}`);
    if (!spec) throw new Error(`${label}: no such published tool action`);
    // A dryRun of a write is a preview an agent may follow freely: it may say `read`.
    const preview = na.args.dryRun === true && na.effect === "read" && spec.effect !== "read";
    if (spec.effect !== na.effect && !preview) {
      throw new Error(
        `${label}: effect ${na.effect} but the action is published as ${spec.effect}`
      );
    }
    const known = new Set(["action", ...spec.required, ...spec.optional]);
    const unknown = Object.keys(na.args).filter((k) => !known.has(k));
    if (unknown.length > 0) {
      throw new Error(`${label}: sends parameters the action does not take: ${unknown.join(", ")}`);
    }
    const missing = spec.required.filter((k) => na.args[k] === undefined);
    if (missing.length > 0)
      throw new Error(`${label}: lacks required parameters: ${missing.join(", ")}`);
    if (na.effect === "read" && options.execute !== false) {
      const reply = await send(ctx, na.tool, na.args);
      if (reply.isError) {
        throw new Error(
          `${label}: following the recommendation fails [${reply.code}]: ${reply.message.slice(0, 300)}`
        );
      }
      executed.push({ action: na, reply });
    }
  }
  return executed;
}

// ---------------------------------------------------------------------------
// Agents, issues, project items
// ---------------------------------------------------------------------------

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
  const registered = await act(ctx, "agent_work", {
    action: "register",
    name,
    role,
    runtime: "claude-code",
    capabilities: ["typescript", "testing"],
    ...(options.budgetTokens ? { budgetTokens: options.budgetTokens } : {}),
  });
  const agent = dataOf(registered, `register ${name}`);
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
    if (
      !(error instanceof SeedToolError) ||
      !/already.?exist|422|validation/i.test(error.message)
    ) {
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
  labels: string[],
  extra: Json = {}
): Promise<{ number: number; nodeId: string; title: string }> {
  const created = dataOf(
    await act(ctx, "manage_issues", {
      action: "create",
      title: tagged(ctx, title),
      description: `${body}\n\nSeed run: ${ctx.runId} (journey ${journey})`,
      labels: [need(ctx.shared, "labels.runTag"), ...labels],
      idempotencyKey: stepKey(ctx, `${journey}-${step}`),
      ...extra,
    }),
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
  return out;
}

/** The registry record (full view) of one agent, read through the product. */
export async function agentRecord(ctx: SeedContext, agentId: string): Promise<Json | undefined> {
  const { items } = await listAll(ctx, "agent_manage", {
    action: "list",
    view: "detail",
    limit: 100,
  });
  return items.find((a) => a.id === agentId);
}

/** Best-effort teardown: releases claims, deregisters agents, closes issues. Never throws. */
export async function teardown(
  ctx: SeedContext,
  claims: { agentId: string; taskId: string }[],
  agentIds: string[],
  issueNumbers: number[]
): Promise<void> {
  for (const c of claims) {
    await send(ctx, "agent_work", {
      action: "release_task",
      agentId: c.agentId,
      taskId: c.taskId,
      reason: "journey teardown",
    }).catch(() => undefined);
  }
  for (const agentId of agentIds) {
    // A claim the journey did not list (a failed loop) would block the deregister.
    const state = await send(ctx, "agent_work", { action: "get_my_state", agentId }).catch(
      () => undefined
    );
    const held = isRecord(state?.body) && isRecord(state.body.data) ? state.body.data.task : null;
    if (isRecord(held) && typeof held.taskId === "string") {
      const released = await send(ctx, "agent_work", {
        action: "release_task",
        agentId,
        taskId: held.taskId,
        reason: "journey teardown",
      }).catch(() => undefined);
      if (released?.code === "CLAIM_HELD") {
        // Submitted for review: take the submission back, then release.
        await send(ctx, "agent_work", {
          action: "withdraw_submission",
          agentId,
          taskId: held.taskId,
        }).catch(() => undefined);
        await send(ctx, "agent_work", {
          action: "release_task",
          agentId,
          taskId: held.taskId,
          reason: "journey teardown",
        }).catch(() => undefined);
      }
    }
    const removed = await send(ctx, "agent_manage", { action: "deregister", agentId }).catch(
      () => undefined
    );
    if (removed?.code === "BUDGET_EXHAUSTED") {
      // Deregistering an exhausted budget is refused (a re-registration would start fresh):
      // raise it first, as the refusal says.
      await send(ctx, "agent_manage", { action: "set_budget", agentId, totalTokens: 1_000_000 });
      await send(ctx, "agent_manage", { action: "deregister", agentId }).catch(() => undefined);
    }
  }
  for (const n of issueNumbers) {
    await send(ctx, "manage_issues", {
      action: "update",
      issueId: String(n),
      status: "closed",
    }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Work loop helpers (strict review gate: a work product names a PR that closes the issue)
// ---------------------------------------------------------------------------

/** The board's view of issues: `fields` (by name) of the project items, keyed by issue node id. */
export async function boardFields(
  ctx: SeedContext,
  projectId: string,
  nodeIds: readonly string[]
): Promise<Map<string, Json>> {
  const { items } = await listAll(ctx, "manage_project", {
    action: "list_items",
    projectId,
    limit: 100,
    view: "detail",
  });
  const out = new Map<string, Json>();
  for (const item of items) {
    if (typeof item.contentId !== "string" || !nodeIds.includes(item.contentId)) continue;
    out.set(item.contentId, isRecord(item.fields) ? item.fields : {});
  }
  return out;
}

/** `agent_status` / `agent_claimed_by` of one issue as the board shows them right now. */
export async function boardState(
  ctx: SeedContext,
  projectId: string,
  issue: { nodeId: string }
): Promise<{ status?: string; claimedBy?: string }> {
  const fields = (await boardFields(ctx, projectId, [issue.nodeId])).get(issue.nodeId) ?? {};
  const status = fields.agent_status;
  const claimedBy = fields.agent_claimed_by;
  return {
    ...(typeof status === "string" && status !== "" ? { status } : {}),
    ...(typeof claimedBy === "string" && claimedBy !== "" ? { claimedBy } : {}),
  };
}

/** Polls the board until the issue shows `status` (the item listing lags writes by seconds). */
export async function boardStatusIs(
  ctx: SeedContext,
  projectId: string,
  issue: { nodeId: string },
  status: string
): Promise<{ status?: string; claimedBy?: string }> {
  return pollUntil(
    `board agent_status of the issue is ${status}`,
    () => boardState(ctx, projectId, issue),
    (state) => state.status === status,
    { timeoutMs: 30_000, everyMs: 3_000 }
  );
}

export interface WorkProductOptions {
  prNumber?: number;
  branch?: string;
  noPrReason?: string;
  testsPassed?: number;
  testsFailed?: number;
  summary?: string;
}

/** A `submit_work_product` call (reply, not asserted): callers decide whether it must succeed. */
export function submitWorkProductRaw(
  ctx: SeedContext,
  who: { agentId: string },
  issueNumber: number,
  options: WorkProductOptions = {}
): Promise<RawReply> {
  const passed = options.testsPassed ?? 6;
  const failed = options.testsFailed ?? 0;
  return send(ctx, "agent_work", {
    action: "submit_work_product",
    agentId: who.agentId,
    taskId: String(issueNumber),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.prNumber !== undefined ? { prNumber: options.prNumber } : {}),
    ...(options.noPrReason ? { noPrReason: options.noPrReason } : {}),
    commitShas: [],
    filesChanged: ["src/refunds/limits.ts", "src/refunds/limits.test.ts"],
    testsPassed: passed,
    testsFailed: failed,
    testsTotal: passed + failed,
    summary: options.summary ?? "Implemented with tests; ready for review",
  });
}

/** A work product that must be accepted. */
export async function submitWorkProduct(
  ctx: SeedContext,
  who: { agentId: string },
  issueNumber: number,
  options: WorkProductOptions = {}
): Promise<Json> {
  const reply = outcome(await submitWorkProductRaw(ctx, who, issueNumber, options));
  if (!reply.ok) throw new StepRefused(reply);
  return dataOf(reply, "work product");
}

/** Work product with a PR, then submit_for_review: the author's side of the strict loop. */
export async function handOverForReview(
  ctx: SeedContext,
  who: { agentId: string },
  issueNumber: number,
  options: WorkProductOptions = {}
): Promise<void> {
  await submitWorkProduct(ctx, who, issueNumber, options);
  await act(ctx, "agent_work", {
    action: "submit_for_review",
    agentId: who.agentId,
    taskId: String(issueNumber),
    summary: options.summary ?? "Ready for review",
  });
}

/** Insight digest of `insights list` for a role, as the items with envelope checked. */
export async function insightItems(
  ctx: SeedContext,
  projectId: string,
  args: Record<string, unknown>
): Promise<Json[]> {
  const body = await entity(ctx, "insights", {
    action: "list",
    projectId,
    limit: 50,
    fresh: true,
    ...args,
  });
  return arr(body.items, "digest.items").map((i, n) => rec(i, `digest.items[${n}]`));
}

/**
 * Whether an insight is about `ref`: its subject, a subject folded into it by cause
 * (`relatedSubjects`), or one of the members of a similar-insights group row (`group.refs`
 * lists every member, strongest first).
 */
function namesRef(insight: Json, ref: string): boolean {
  if (isRecord(insight.subject) && String(insight.subject.ref) === ref) return true;
  if (
    Array.isArray(insight.relatedSubjects) &&
    insight.relatedSubjects.some((s) => isRecord(s) && String(s.ref) === ref)
  ) {
    return true;
  }
  return (
    isRecord(insight.group) &&
    Array.isArray(insight.group.refs) &&
    insight.group.refs.some((r) => String(r) === ref)
  );
}

/** The insight of `type` that is about `ref` (see { namesRef}), if the digest raises one. */
export function insightAbout(items: readonly Json[], type: string, ref: string): Json | undefined {
  return items.find((i) => i.type === type && namesRef(i, ref));
}

/**
 * The calls expected of an insight about `subjectRef`, restated for the row that stands for it.
 * A similar-insights group row carries the next call of its lead, not of every member it lists,
 * so when `subjectRef` is a member of a group led by `leadRef`, the args that name the subject
 * (an issue or PR number, as a number or a string) name the lead instead.
 */
export function callsAboutLead<T extends { args: Json }>(
  calls: readonly T[],
  subjectRef: string,
  leadRef: string
): T[] {
  const bare = (ref: string) => ref.replace(/^#/, "");
  const [from, to] = [bare(subjectRef), bare(leadRef)];
  const swap = (value: unknown): unknown => {
    if (typeof value === "string" && value === from) return to;
    if (typeof value === "number" && String(value) === from) return Number(to);
    return value;
  };
  return calls.map((call) => ({
    ...call,
    args: Object.fromEntries(Object.entries(call.args).map(([key, v]) => [key, swap(v)])),
  }));
}

/**
 * The insight of `type` that names `ref` as its subject or among the agents it covers: a fleet
 * verdict (`agent_stale`) is raised once for the project and lists its agents in `agentIds`.
 */
export function insightCovering(
  items: readonly Json[],
  type: string,
  ref: string
): Json | undefined {
  return items.find(
    (i) =>
      i.type === type &&
      (namesRef(i, ref) || (Array.isArray(i.agentIds) && i.agentIds.includes(ref)))
  );
}

/**
 * The insights of this run: those whose subject, evidence or headline carries its run id.
 * The seed project outlives runs, so leftovers of another run can sit in a digest; following their
 * calls (their milestone or issue may be gone) says nothing about the product under test.
 */
export function ownInsights(ctx: SeedContext, items: readonly Json[]): Json[] {
  return items.filter((i) => JSON.stringify(i).includes(ctx.runId));
}
