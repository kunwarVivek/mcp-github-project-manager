import type { Json } from "../runtime/client";
import { isRecord, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { pollUntil, tagged } from "../runtime/util";
import { maybe, need } from "../state";

/**
 * insight: what a PM / engineering manager reads after the work happened.
 * Analytics, milestone metrics, status updates, events, tool discovery and
 * the AI-degradation contract. Only reads and one status update (additive).
 */

function fail(message: string): never {
  throw new Error(message);
}

function expectRecord(value: unknown, label: string): Json {
  if (!isRecord(value))
    fail(`${label}: expected an object, got ${JSON.stringify(value)?.slice(0, 300)}`);
  return value;
}

function num(value: unknown, label: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    fail(`${label}: expected a number, got ${JSON.stringify(value)}`);
  }
  return value;
}

function arr(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value))
    fail(`${label}: expected an array, got ${JSON.stringify(value)?.slice(0, 300)}`);
  return value;
}

/** Milestone list actions return a bare array or wrap it; accept both. */
function milestoneList(data: unknown, label: string): Json[] {
  const list = Array.isArray(data)
    ? data
    : isRecord(data)
      ? (["milestones", "items", "data"].map((k) => data[k]).find(Array.isArray) ?? undefined)
      : undefined;
  return arr(list, label).map((entry, i) => expectRecord(entry, `${label}[${i}]`));
}

async function analytics(ctx: SeedContext, projectId: string, extra: Json) {
  const { data } = await ctx.client.call("analytics", { projectId, ...extra });
  return expectRecord(data, `analytics/${String(extra.action)}`);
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
  if (Object.keys(expectRecord(summary.byStatus, "byStatus")).length === 0) {
    fail("project_summary.byStatus is empty: items carry no Status value");
  }

  const velocity = await analytics(ctx, projectId, { action: "sprint_velocity" });
  const iterations = arr(velocity.iterations, "sprint_velocity.iterations").map((it, i) =>
    expectRecord(it, `sprint_velocity.iterations[${i}]`)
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
    (n, b) => n + num(expectRecord(b, "bucket").closedItems, "bucket.closedItems"),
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

  for (const ref of refs) {
    const { data } = await ctx.client.call("manage_milestones", {
      action: "get_metrics",
      milestoneId: String(ref.number),
    });
    const m = expectRecord(data, `get_metrics(${ref.title})`);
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

  const { data: upcomingData } = await ctx.client.call("manage_milestones", {
    action: "get_upcoming",
    daysAhead: 365,
    limit: 50,
  });
  const upcoming = milestoneList(upcomingData, "get_upcoming");
  const { data: overdueData } = await ctx.client.call("manage_milestones", {
    action: "get_overdue",
    limit: 50,
  });
  const overdue = milestoneList(overdueData, "get_overdue");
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
    if (due > Date.now() && due < Date.now() + 365 * 86_400_000 && !inUpcoming && !inOverdue) {
      // Closed or fully-complete milestones may legitimately drop out of upcoming.
      ctx.log(`milestone ${ref.title} (due ${ref.dueOn}) absent from get_upcoming`);
    }
    if (inUpcoming && inOverdue) fail(`milestone ${ref.title} is both upcoming and overdue`);
  }
}

async function statusUpdateSection(ctx: SeedContext, projectId: string, full: boolean) {
  const body = tagged(ctx, "Instant Refunds weekly status: on track");
  const { data: created } = await ctx.client.call("manage_status_updates", {
    action: "create",
    projectId,
    body,
    status: "ON_TRACK",
  });
  const c = expectRecord(created, "status update create");
  const id = c.id;
  if (typeof id !== "string" || id === "") fail("status update create returned no id");
  if (c.status !== "ON_TRACK")
    fail(`status update created with status ${String(c.status)}, expected ON_TRACK`);
  ctx.manifest.record({ domain: "insight", kind: "status-update", id });
  if (!full) return;

  const list = await pollUntil(
    "status update visible in list",
    async () => {
      const { data } = await ctx.client.call("manage_status_updates", {
        action: "list",
        projectId,
        first: 10,
      });
      return expectRecord(data, "status update list");
    },
    (l) => Array.isArray(l.statusUpdates) && l.statusUpdates.some((u) => isRecord(u) && u.id === id)
  );
  if (num(list.totalCount, "list.totalCount") < 1)
    fail("status update list: totalCount < 1 after create");

  const { data: got } = await ctx.client.call("manage_status_updates", {
    action: "get",
    statusUpdateId: id,
  });
  const g = expectRecord(got, "status update get");
  if (g.id !== id || g.body !== body || g.status !== "ON_TRACK") {
    fail(
      `status update get mismatch: expected ${id}/ON_TRACK/"${body}", got ${JSON.stringify(g).slice(0, 300)}`
    );
  }
}

async function eventsSection(ctx: SeedContext) {
  const { data } = await ctx.client.call("manage_events", { action: "get_recent", limit: 5 });
  const r = expectRecord(data, "get_recent");
  const events = arr(r.events, "get_recent.events");
  if (r.success !== true) fail(`get_recent: success=${String(r.success)}`);
  if (r.count !== events.length)
    fail(`get_recent: count ${String(r.count)} != events.length ${events.length}`);
  // Empty is allowed: events only accumulate when the webhook server is on.
  for (const e of events) expectRecord(e, "event");
}

async function discoverySection(ctx: SeedContext) {
  const { data } = await ctx.client.call("discover_tools", {});
  const catalog = expectRecord(data, "discover_tools");
  const tools = new Set<string>(["discover_tools"]);
  for (const [domain, entry] of Object.entries(catalog)) {
    if (domain === "aiStatus") continue;
    const e = expectRecord(entry, `catalog.${domain}`);
    if (typeof e.tool !== "string") fail(`catalog.${domain}: no tool name`);
    if (arr(e.actions, `catalog.${domain}.actions`).length === 0)
      fail(`catalog.${domain}: empty action list`);
    for (const t of e.tool.split("/")) tools.add(t.trim());
  }
  if (tools.size !== 21) {
    fail(
      `discover_tools advertises ${tools.size} tools, expected 21: ${[...tools].sort().join(", ")}`
    );
  }
  if (!isRecord(catalog.aiStatus)) fail("discover_tools: aiStatus missing from the full catalog");
}

async function expectTypedAiError(ctx: SeedContext, tool: string, args: Json): Promise<void> {
  try {
    await ctx.client.call(tool, args);
  } catch (error) {
    if (!(error instanceof SeedToolError)) throw error;
    if (!error.code) fail(`${tool}/${String(args.action)}: error has no code`);
    if (!/API_KEY|AI_[A-Z]+_(MODEL|PROVIDER)/.test(error.message)) {
      fail(
        `${tool}/${String(args.action)} failed [${error.code}] without naming the env vars to set: ${error.message.slice(0, 300)}`
      );
    }
    return;
  }
  fail(`${tool}/${String(args.action)} succeeded although no AI provider is configured`);
}

async function aiDegradationSection(ctx: SeedContext) {
  const pre = ctx.shared.get("preflight");
  const aiAvailable = isRecord(pre) && pre.aiAvailable === true;
  if (aiAvailable) {
    ctx.log("AI provider configured; skipping degradation probes");
    return;
  }
  const task = maybe(ctx.shared, "work.tasks")?.[0];

  await expectTypedAiError(ctx, "ai_generate", {
    action: "generate_prd",
    projectIdea: "Instant refunds for card payments",
    projectName: "Instant Refunds",
    author: "seed",
  });
  await expectTypedAiError(ctx, "ai_generate", {
    action: "parse_prd",
    prdContent: "# Instant Refunds\n\n## Goals\n- Refund card payments within seconds\n",
  });
  await expectTypedAiError(ctx, "ai_analyze", {
    action: "triage_issue",
    projectId: maybe(ctx.shared, "project.id") ?? "PVT_seed",
    issueId: task?.nodeId ?? "I_seed",
    issueNumber: task?.number ?? 1,
    issueTitle: task?.title ?? "Seed issue",
  });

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
  expectRecord(data, "ai_plan/calculate_capacity without AI");
}

export const domain = defineDomain({
  name: "insight",
  dependsOn: ["agents", "sprints"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 30, full: 120 },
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
      return;
    }

    await analyticsSection(ctx, projectId, completed);
    await milestoneSection(ctx);
    await statusUpdateSection(ctx, projectId, true);
    await eventsSection(ctx);
    await discoverySection(ctx);
    await aiDegradationSection(ctx);
  },
});
