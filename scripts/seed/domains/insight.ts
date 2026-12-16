import {
  act,
  arr,
  dataOf,
  entity,
  listAll,
  listPage,
  outcome,
  parseNextActions,
  rec,
  send,
} from "../journeys/support";
import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { pollUntil } from "../runtime/util";
import { maybe, need } from "../state";

/**
 * insight: what a PM / engineering manager reads after the work happened.
 * Analytics, milestone metrics, status updates, events, tool discovery and
 * the AI-degradation contract. Only reads and one status update (additive).
 */

/** An AI-backed writer that is unavailable must say so quickly, not time out. */
const AI_UNAVAILABLE_BUDGET_MS = 10_000;

function fail(message: string): never {
  throw new Error(message);
}

function num(value: unknown, label: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    fail(`${label}: expected a number, got ${JSON.stringify(value)}`);
  }
  return value;
}

function analytics(ctx: SeedContext, projectId: string, extra: Json) {
  return entity(ctx, "analytics", { projectId, ...extra });
}

async function analyticsSection(ctx: SeedContext, projectId: string, completed: number) {
  // Project item listing lags; wait until the summary sees the completed work.
  const summary = await pollUntil(
    "analytics/project_summary sees completed tasks",
    () => analytics(ctx, projectId, { action: "project_summary" }),
    (s) =>
      typeof s.closedItems === "number" &&
      s.closedItems >= completed &&
      num(s.itemCount, "itemCount") > 0
  );
  const open = num(summary.openItems, "project_summary.openItems");
  const closed = num(summary.closedItems, "project_summary.closedItems");
  if (open + closed !== summary.itemCount) {
    fail(
      `project_summary: openItems ${open} + closedItems ${closed} != itemCount ${String(summary.itemCount)}`
    );
  }
  if (summary.truncated === true) fail("project_summary was truncated on a seed-sized project");
  if (Object.keys(rec(summary.byStatus, "byStatus")).length === 0) {
    fail("project_summary.byStatus is empty: items carry no Status value");
  }

  const velocity = await analytics(ctx, projectId, { action: "sprint_velocity" });
  const iterations = arr(velocity.iterations, "sprint_velocity.iterations").map((it, i) =>
    rec(it, `sprint_velocity.iterations[${i}]`)
  );
  if (iterations.length === 0)
    fail("sprint_velocity: no iterations although the seed created sprints");
  const committed = iterations.reduce((n, it) => n + num(it.committedItems, "committedItems"), 0);
  if (committed === 0)
    fail("sprint_velocity: no iteration has committed items; sprint assignment is not visible");

  const sprint = maybe(ctx.shared, "sprints.current");
  const burndown = await analytics(ctx, projectId, {
    action: "sprint_burndown",
    ...(sprint ? { sprintId: sprint.id } : {}),
  });
  if (burndown.iteration === null)
    fail("sprint_burndown: no iteration resolved for the current sprint");
  if (num(burndown.totalScope, "totalScope") <= 0)
    fail("sprint_burndown: totalScope is 0 for the current sprint");
  if (arr(burndown.days, "sprint_burndown.days").length === 0)
    fail("sprint_burndown: no days returned");

  const cycle = await analytics(ctx, projectId, { action: "cycle_time", sinceDays: 30 });
  const cycleCount = num(cycle.count, "cycle_time.count");
  if (completed > 0 && cycleCount < 1)
    fail(`cycle_time: count ${cycleCount} but ${completed} tasks were completed`);
  if (cycleCount > 0 && cycle.medianDays === null)
    fail("cycle_time: count > 0 but medianDays is null");

  const through = await analytics(ctx, projectId, {
    action: "throughput",
    sinceDays: 30,
    bucket: "day",
  });
  const totalClosed = num(through.totalClosed, "throughput.totalClosed");
  if (completed > 0 && totalClosed < completed) {
    fail(
      `throughput: totalClosed ${totalClosed} < ${completed} tasks completed in the agents wave`
    );
  }
  const bucketSum = arr(through.buckets, "throughput.buckets").reduce<number>(
    (n, b) => n + num(rec(b, "bucket").closedItems, "bucket.closedItems"),
    0
  );
  if (bucketSum !== totalClosed)
    fail(`throughput: buckets sum ${bucketSum} != totalClosed ${totalClosed}`);
  ctx.log(
    `analytics ok: closed=${closed} committed=${committed} cycle.count=${cycleCount} throughput=${totalClosed}`
  );
}

async function milestoneSection(ctx: SeedContext) {
  const refs = [maybe(ctx.shared, "milestones.mvp"), maybe(ctx.shared, "milestones.ga")].filter(
    (m): m is NonNullable<typeof m> => m !== undefined
  );
  if (refs.length === 0)
    fail('seed state "milestones.mvp"/"milestones.ga" missing: labels-milestones did not run');

  // The slip fixtures are milestones too: their numbers must agree with the issues behind them.
  refs.push(need(ctx.shared, "slip.overdue").milestone, need(ctx.shared, "slip.tight").milestone);

  for (const ref of refs) {
    const m = await entity(ctx, "manage_milestones", {
      action: "get_metrics",
      milestoneId: String(ref.number),
    });
    const open = num(m.openIssues, "openIssues");
    const closed = num(m.closedIssues, "closedIssues");
    const total = num(m.totalIssues, "totalIssues");
    if (open + closed !== total)
      fail(`milestone ${ref.title}: open ${open} + closed ${closed} != total ${total}`);
    const pct = num(m.completionPercentage, "completionPercentage");
    const expected = total === 0 ? 0 : (closed / total) * 100;
    if (Math.abs(pct - expected) > 1) {
      fail(
        `milestone ${ref.title}: completionPercentage ${pct} but closed/total = ${expected.toFixed(1)}`
      );
    }
    const due = Date.parse(ref.dueOn);
    if (!Number.isNaN(due) && m.isOverdue !== (due < Date.now() && open > 0)) {
      fail(
        `milestone ${ref.title}: isOverdue=${String(m.isOverdue)} inconsistent with dueOn ${ref.dueOn} and ${open} open issues`
      );
    }
  }

  // Walk every page: the repository holds milestones of earlier runs, so one page can miss ours.
  const { items: upcoming } = await listAll(ctx, "manage_milestones", {
    action: "get_upcoming",
    daysAhead: 365,
    limit: 50,
  });
  const { items: overdue } = await listAll(ctx, "manage_milestones", {
    action: "get_overdue",
    limit: 50,
  });
  for (const m of upcoming) {
    if (m.isOverdue === true) fail(`get_upcoming returned overdue milestone ${String(m.title)}`);
  }
  for (const m of overdue) {
    if (m.isOverdue !== true) fail(`get_overdue returned non-overdue milestone ${String(m.title)}`);
  }
  for (const ref of refs) {
    const due = Date.parse(ref.dueOn);
    if (Number.isNaN(due)) continue;
    const inUpcoming = upcoming.some((m) => m.title === ref.title);
    const inOverdue = overdue.some((m) => m.title === ref.title);
    // Every milestone of the run holds open issues, so each is either upcoming or overdue.
    if (due > Date.now() && !inUpcoming) {
      fail(`milestone ${ref.title} (due ${ref.dueOn}) is open and in the future but not upcoming`);
    }
    if (due < Date.now() && !inOverdue) {
      fail(`milestone ${ref.title} (due ${ref.dueOn}) is past due with open work but not overdue`);
    }
    if (inUpcoming && inOverdue) fail(`milestone ${ref.title} is both upcoming and overdue`);
  }
}

/**
 * The status the PM publishes is the one the product recommends: the draft is judged against
 * the known fixture (an overdue milestone with open issues cannot be ON_TRACK), and that very
 * draft is what gets posted and read back.
 */
async function statusUpdateSection(ctx: SeedContext, projectId: string, full: boolean) {
  const overdue = need(ctx.shared, "slip.overdue");
  const brief = await analytics(ctx, projectId, { action: "status_draft" });
  const draft = rec(brief.draft, "status_draft.draft");
  if (draft.suggestedStatus !== "OFF_TRACK") {
    fail(
      `status_draft suggests ${String(draft.suggestedStatus)} although "${overdue.milestone.title}" is past due with ${overdue.issues.length} open issues; expected OFF_TRACK`
    );
  }
  const post = parseNextActions(brief.nextActions, "status_draft nextActions")[0];
  if (post?.tool !== "manage_status_updates" || post.args.action !== "create") {
    fail(`status_draft's first next call must post the draft, got ${JSON.stringify(post)}`);
  }
  const body = post.args.body;
  if (typeof body !== "string" || body === "") fail("status_draft's create call has no body");
  const c = dataOf(await act(ctx, post.tool, post.args), "status update create");
  const id = c.id;
  if (typeof id !== "string" || id === "") fail("status update create returned no id");
  if (c.status !== draft.suggestedStatus) {
    fail(
      `posted status ${String(c.status)} differs from the draft's ${String(draft.suggestedStatus)}`
    );
  }
  // GitHub offers no delete mutation for status updates; they go with the project.
  ctx.manifest.record({ domain: "insight", kind: "status-update", id });
  if (!full) return;

  // Newest first: the update just posted heads the list once GitHub shows it.
  await pollUntil(
    "status update visible in list",
    async () => {
      const { data } = await ctx.client.call("manage_status_updates", {
        action: "list",
        projectId,
        limit: 10,
      });
      return listPage(data, "status update list");
    },
    (page) => page.items.some((u) => u.id === id)
  );

  const g = dataOf(
    await act(ctx, "manage_status_updates", { action: "get", statusUpdateId: id }),
    "status update get"
  );
  if (g.id !== id || g.body !== body || g.status !== "OFF_TRACK") {
    fail(
      `status update get mismatch: expected ${id}/OFF_TRACK/"${body}", got ${JSON.stringify(g).slice(0, 300)}`
    );
  }
}

/** Every successful write announces itself on the event stream (`mutation.completed`). */
async function eventsSection(ctx: SeedContext) {
  // The status update just posted is a mutation: the stream must hold at least that announcement.
  const page = await pollUntil(
    "mutation.completed events on the stream",
    async () => {
      const { data } = await ctx.client.call("manage_events", {
        action: "get_recent",
        kind: "mutation.completed",
        limit: 5,
      });
      return listPage(data, "get_recent");
    },
    (p) => p.items.length >= 1,
    { timeoutMs: 15_000, everyMs: 1_000 }
  );
  if (page.items.length > 5) fail(`get_recent returned ${page.items.length} events for limit 5`);
  for (const e of page.items) {
    if (typeof e.id !== "string" || typeof e.type !== "string" || typeof e.time !== "string") {
      fail(`event summary lacks id/type/time: ${JSON.stringify(e).slice(0, 200)}`);
    }
  }
}

async function discoverySection(ctx: SeedContext) {
  const catalog = await entity(ctx, "discover_tools", {});
  const tools = new Set<string>(["discover_tools"]);
  for (const [domain, overview] of Object.entries(catalog)) {
    if (domain === "aiStatus" || domain === "hint") continue;
    // The overview is slim (tool, description, actions); the effects come with the domain.
    rec(overview, `catalog.${domain}`);
    const e = await entity(ctx, "discover_tools", { domain });
    if (typeof e.tool !== "string") fail(`catalog.${domain}: no tool name`);
    const actions = arr(e.actions, `catalog.${domain}.actions`);
    if (actions.length === 0) fail(`catalog.${domain}: empty action list`);
    // Every tool is a per-action spec tool: each action says its effect and parameters.
    const details = arr(e.actionDetails, `catalog.${domain}.actionDetails`);
    if (details.length !== actions.length) {
      fail(`catalog.${domain}: ${details.length} action details for ${actions.length} actions`);
    }
    for (const t of e.tool.split("/")) tools.add(t.trim());
  }
  if (tools.size !== 21) {
    fail(
      `discover_tools advertises ${tools.size} tools, expected 21: ${[...tools].sort().join(", ")}`
    );
  }
  if (!("aiStatus" in catalog)) fail("discover_tools: aiStatus missing from the full catalog");
}

/**
 * Without an AI provider every model-backed writer answers AI_UNAVAILABLE at
 * once, naming what to configure; the read-only planners that need no model
 * still answer. With one, the writers preview (apply:false) and change nothing.
 */
async function aiSection(ctx: SeedContext, projectId: string) {
  const aiAvailable = maybe(ctx.shared, "preflight.aiAvailable") === true;
  const task = maybe(ctx.shared, "work.tasks")?.[0];
  const calls: Array<{ tool: string; args: Json }> = [
    {
      tool: "ai_generate",
      args: {
        action: "draft_prd",
        projectIdea: "Instant refunds for card payments, settled within seconds",
        projectName: "Instant Refunds",
        author: "seed",
        apply: false,
      },
    },
    {
      tool: "ai_analyze",
      args: {
        action: "triage_issue",
        projectId,
        issueId: task ? String(task.number) : "1",
        issueNumber: task?.number ?? 1,
        issueTitle: task?.title ?? "Seed issue",
        apply: false,
      },
    },
  ];

  for (const { tool, args } of calls) {
    const reply = await send(ctx, tool, args);
    const label = `${tool}/${String(args.action)}`;
    if (aiAvailable) {
      const result = outcome(reply);
      if (!result.ok) {
        // A provider that cannot answer (e.g. client sampling, which this
        // client does not offer) must fail typed and flagged degraded, with
        // nothing written. Stop after one such call: repeating it would only
        // trip the server's circuit breaker for the rest of the run.
        const meta = isRecord(result.data) && isRecord(result.data.meta) ? result.data.meta : {};
        if (result.code !== "AI_CALL_FAILED" || meta.degraded !== true) {
          fail(
            `${label} preview failed with a provider configured: [${result.code}] ${result.message.slice(0, 300)}`
          );
        }
        ctx.log(
          `${label}: provider ${String(meta.provider)} could not answer (typed AI_CALL_FAILED, degraded)`
        );
        break;
      }
      if (isPersisted(result.data))
        fail(
          `${label} with apply:false stored something: ${JSON.stringify(result.data).slice(0, 200)}`
        );
      continue;
    }
    const result = outcome(reply);
    if (result.ok) fail(`${label} succeeded although no AI provider is configured`);
    if (result.code !== "AI_UNAVAILABLE") {
      fail(
        `${label} should answer AI_UNAVAILABLE without a provider, got [${String(result.code)}] ${result.message.slice(0, 300)}`
      );
    }
    if (reply.ms > AI_UNAVAILABLE_BUDGET_MS) {
      fail(
        `${label} took ${reply.ms} ms to say the AI is unavailable (budget ${AI_UNAVAILABLE_BUDGET_MS} ms)`
      );
    }
    if (!/API_KEY|AI_[A-Z]+_(MODEL|PROVIDER)|provider/i.test(reply.message)) {
      fail(
        `${label} says AI_UNAVAILABLE without naming what to configure: ${reply.message.slice(0, 300)}`
      );
    }
  }

  // Heuristic (non-AI) planning must still answer without a provider.
  const { data } = await ctx.client.call("ai_plan", {
    action: "calculate_capacity",
    velocity: 20,
    sprintDurationDays: 10,
    teamMembers: [
      { name: "engineer-a", availabilityPercent: 100 },
      { name: "engineer-b", availabilityPercent: 80 },
    ],
  });
  rec(data, "ai_plan/calculate_capacity without AI");
}

/** A PRD preview carries no issue number: it was not stored. */
function isPersisted(data: unknown): boolean {
  return isRecord(data) && data.issueNumber !== undefined;
}

export const domain = defineDomain({
  name: "insight",
  dependsOn: ["agents", "sprints"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 10, full: 10 },
  async run(ctx) {
    const full = ctx.tier === "full";
    const projectId = need(ctx.shared, "project.id");
    const completed = maybe(ctx.shared, "agents.completedTasks")?.length ?? 0;

    if (!full) {
      const summary = await analytics(ctx, projectId, { action: "project_summary" });
      if (num(summary.itemCount, "itemCount") <= 0)
        fail("project_summary: itemCount is 0 for the seed project");
      await statusUpdateSection(ctx, projectId, false);
      await discoverySection(ctx);
      await aiSection(ctx, projectId);
      return;
    }

    await analyticsSection(ctx, projectId, completed);
    await milestoneSection(ctx);
    await statusUpdateSection(ctx, projectId, true);
    await eventsSection(ctx);
    await discoverySection(ctx);
    await aiSection(ctx, projectId);
    // A paging walk over the status history ends and never repeats an update.
    await listAll(ctx, "manage_status_updates", { action: "list", projectId, limit: 5 });
  },
});
