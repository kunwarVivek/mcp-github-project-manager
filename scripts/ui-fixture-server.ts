/**
 * Serves the real HttpServer (dashboard API, AG-UI stream, built /ui) over fixture
 * data, so the SPA can be developed and checked without GitHub.
 *
 *   pnpm run build:ui && pnpm run dev:ui:fixture
 *   open http://127.0.0.1:3901/ui/   (token: fixture-token)
 *
 * Data is deterministic; FIXTURE_DRIFT=1 makes it move every few seconds (budgets climb,
 * a stale agent recovers) so STATE_DELTA handling is visible. The API is the real
 * DashboardApi over fixture services, so validation and defaults are the server's own.
 * Fixture mode only: nothing here talks to GitHub.
 */
import "reflect-metadata";
import { classifyAgentHealth } from "../src/domain/agent-health";
import type { AgentActivityEntry } from "../src/domain/agent-orchestration-types";
import {
  assessSprintHealth,
  type SwarmAttention,
  summarizeFleetBudget,
} from "../src/domain/briefs";
import { buildReleaseReadiness } from "../src/domain/briefs/release-readiness";
import type { NextAction } from "../src/domain/contract/actions";
import type { DashboardBriefName } from "../src/domain/dashboard/api";
import type { DashboardAttention, DashboardState } from "../src/domain/dashboard/state";
import {
  INSIGHT_FAMILY_BY_TYPE,
  type Insight,
  type InsightRole,
} from "../src/domain/insights/types";
import { defaultOpsPolicyDocument } from "../src/domain/policy";
import { ResourceNotFoundError, ResourceStatus, ResourceType } from "../src/domain/resource-types";
import type { Milestone, Sprint } from "../src/domain/types";
import { DashboardApi } from "../src/infrastructure/dashboard/DashboardApi";
import { EventStore } from "../src/infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../src/infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../src/infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../src/infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../src/infrastructure/http/HttpServer";
import { pageOfArray } from "../src/services/agent/AgentQueryService";
import { SetupReadinessService } from "../src/services/ops/SetupReadinessService";
import { pluralize } from "../ui/src/lib/format";

const PORT = Number(process.env.FIXTURE_PORT ?? 3901);
const TOKEN = "fixture-token";
const PROJECT = "PVT_fixture";
const started = Date.now();

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

/**
 * One dataset, every panel. Agents, claims, budgets, the review queue, the sprint and the
 * milestones are defined once below; each API response is derived from them, so the Fleet
 * figures, the roster, the budget table and the insights always agree.
 *
 * FIXTURE_SCENARIO=empty  nothing registered, no sprint, no milestones (empty states)
 * FIXTURE_SCENARIO=error  every section and endpoint fails (error states)
 */
const SCENARIO = process.env.FIXTURE_SCENARIO ?? "default";
const EMPTY = SCENARIO === "empty";
const FAILING = SCENARIO === "error";

const WARNING_FRACTION = 0.8;
const STALE_AFTER_MINUTES = 30;

/**
 * Off by default: every load of the page shows the same numbers. FIXTURE_DRIFT=1 makes the
 * state move every few seconds (budgets climb, a stale agent recovers) to exercise STATE_DELTA.
 */
const DRIFT = process.env.FIXTURE_DRIFT === "1";
let tick = 0;
const drift = (): number => (DRIFT ? tick : 0);

interface FixtureAgent {
  id: string;
  name: string;
  role: string;
  runtime: string;
  status: "working" | "idle" | "blocked";
  task?: { number: number; title: string; claimedMinutesAgo: number };
  heartbeatMinutesAgo: number;
  budgetTotal: number;
  budgetUsed: number;
  completedToday: number;
}

/** The registry as it is at this tick: lead-1 burns budget, builder-2 recovers after a few ticks. */
function registry(): FixtureAgent[] {
  if (EMPTY) return [];
  return [
    {
      id: "lead-1",
      name: "Lead 1",
      role: "general",
      runtime: "claude-code",
      status: "working",
      task: { number: 219, title: "Dashboard role routing", claimedMinutesAgo: 130 },
      heartbeatMinutesAgo: 2,
      budgetTotal: 20000,
      budgetUsed: Math.min(19000, 16400 + drift() * 150),
      completedToday: 3,
    },
    {
      id: "builder-2",
      name: "Builder 2",
      role: "engineer",
      runtime: "codex",
      status: "working",
      task: { number: 231, title: "Budget meter component", claimedMinutesAgo: 220 },
      heartbeatMinutesAgo: drift() > 3 ? 1 : 47,
      budgetTotal: 20000,
      budgetUsed: 5200,
      completedToday: 1,
    },
    {
      id: "scout-3",
      name: "Scout 3",
      role: "qa",
      runtime: "cli",
      status: "blocked",
      heartbeatMinutesAgo: 190,
      budgetTotal: 20000,
      budgetUsed: 20000,
      completedToday: 0,
    },
    {
      id: "reviewer-1",
      name: "Reviewer 1",
      role: "reviewer",
      runtime: "claude-code",
      status: "idle",
      heartbeatMinutesAgo: 1,
      budgetTotal: 20000,
      budgetUsed: 3000,
      completedToday: 5,
    },
  ];
}

const isStale = (a: FixtureAgent): boolean => a.heartbeatMinutesAgo >= STALE_AFTER_MINUTES;
const percentOf = (a: FixtureAgent): number =>
  Math.round((a.budgetUsed / a.budgetTotal) * 1000) / 10;
const isExhausted = (a: FixtureAgent): boolean => a.budgetUsed >= a.budgetTotal;
const isWarning = (a: FixtureAgent): boolean =>
  isExhausted(a) || a.budgetUsed / a.budgetTotal >= WARNING_FRACTION;
const LEAD_RUNS_OUT_HOURS = 3;

const BLOCKED_ON = 212;
const UNCLAIMED_READY = 5;

interface FixtureReview {
  number: number;
  title: string;
  waitingMinutes: number;
  submittedBy: string;
}

function reviews(): FixtureReview[] {
  if (EMPTY) return [];
  return [
    {
      number: 244,
      title: "Role routing for the dashboard",
      waitingMinutes: 1860,
      submittedBy: "lead-1",
    },
    { number: 240, title: "Add budget meter", waitingMinutes: 1700, submittedBy: "builder-2" },
    {
      number: 236,
      title: "Attention digest endpoint",
      waitingMinutes: 1530,
      submittedBy: "lead-1",
    },
    {
      number: 229,
      title: "Heartbeat staleness window",
      waitingMinutes: 1450,
      submittedBy: "builder-2",
    },
  ];
}

const MILESTONE_DUE_DAYS = 8;
const MILESTONE_SLIP_DAYS = 6;
const MILESTONE_OPEN = 14;
const MILESTONE_CLOSED = 22;
const dayMonth = (iso: string): string =>
  new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" });

function sprintHealth() {
  if (EMPTY) return null;
  return assessSprintHealth({
    sprint: { id: "s14", title: "Sprint 14", startsAt: ago(60 * 24 * 9), endsAt: inDays(5) },
    unit: "points",
    scope: 48,
    completed: 25,
    scopeAdded: 6,
    scopeRemoved: 2,
    now: new Date(),
  });
}

const sprintActions = (): NextAction[] => [
  {
    tool: "manage_sprints",
    args: { action: "plan", sprintId: "s14" },
    effect: "read",
    reason: "See which items to cut or defer to bring the sprint back on the ideal line",
  },
  {
    tool: "manage_sprints",
    args: { action: "remove_issues", sprintId: "s14", issueNumbers: [231, 219] },
    effect: "write",
    reason: "Move the lowest-priority open items out of the sprint",
  },
];

function insight(
  type: keyof typeof INSIGHT_FAMILY_BY_TYPE,
  severity: Insight["severity"],
  score: number,
  headline: string,
  subject: Insight["subject"],
  evidence: Insight["evidence"],
  roles: InsightRole[],
  next: Insight["next"],
  extra: Partial<Insight> = {}
): Insight {
  return {
    id: `${type}:${subject.ref}`,
    family: INSIGHT_FAMILY_BY_TYPE[type],
    type,
    severity,
    score,
    headline,
    subject,
    evidence,
    relatedSubjects: [],
    roles,
    next,
    firstSeenAt: ago(90),
    ...extra,
  };
}

function insights(): Insight[] {
  if (EMPTY) return [];
  const agents = registry();
  const found: Insight[] = [];
  const dueOn = inDays(MILESTONE_DUE_DAYS);
  found.push(
    insight(
      "milestone_at_risk",
      "critical",
      91,
      `Milestone v2.1 will miss ${dayMonth(dueOn)} by about ${pluralize(MILESTONE_SLIP_DAYS, "day")}`,
      {
        kind: "milestone",
        ref: "v2.1",
        title: "Dashboard release",
        url: "https://github.com/acme/app/milestone/4",
      },
      [
        { metric: "projected_slip_days", value: MILESTONE_SLIP_DAYS, threshold: 3 },
        { metric: "open_items", value: MILESTONE_OPEN, window: "14d" },
      ],
      ["exec", "pm"],
      [
        {
          tool: "manage_milestones",
          args: { action: "get", milestoneNumber: 4 },
          effect: "read",
          reason: "Inspect the open items behind the slip",
        },
        {
          tool: "manage_milestones",
          args: {
            action: "update",
            milestoneNumber: 4,
            dueOn: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS).slice(0, 10),
          },
          effect: "write",
          reason: "Move the due date, or cut scope to hold it",
        },
      ],
      {
        forecast: { confidence: "medium", breachAt: inDays(1) },
        relatedSubjects: [
          { kind: "issue", ref: "#212" },
          { kind: "issue", ref: "#219" },
        ],
      }
    ),
    insight(
      "blocked_chain",
      "high",
      78,
      `Three issues are blocked behind #${BLOCKED_ON} (OAuth callback)`,
      {
        kind: "issue",
        ref: `#${BLOCKED_ON}`,
        title: "OAuth callback fails behind proxy",
        url: `https://github.com/acme/app/issues/${BLOCKED_ON}`,
      },
      [
        { metric: "blocked_items", value: 3 },
        { metric: "blocked_for_days", value: 5, threshold: 2 },
      ],
      ["exec", "pm", "em", "orchestrator"],
      [
        {
          tool: "manage_issues",
          args: { action: "get", issueNumber: BLOCKED_ON },
          effect: "read",
          reason: "Read the blocker and its dependents",
        },
      ],
      { agentIds: ["scout-3"] }
    )
  );
  for (const agent of agents.filter(isStale).filter((a) => a.task !== undefined)) {
    found.push(
      insight(
        "agent_stale",
        "high",
        72,
        `Agent ${agent.id} has not reported in for ${agent.heartbeatMinutesAgo} minutes`,
        { kind: "agent", ref: agent.id },
        [
          {
            metric: "minutes_since_heartbeat",
            value: agent.heartbeatMinutesAgo,
            threshold: STALE_AFTER_MINUTES,
          },
        ],
        ["em", "orchestrator"],
        [
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale", dryRun: true },
            effect: "read",
            reason: "Preview which claims would return to the pool",
          },
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale" },
            effect: "write",
            reason: `Release the stale claim so another agent can take #${agent.task?.number}`,
          },
        ],
        { agentIds: [agent.id] }
      )
    );
  }
  const lead = agents.find((a) => a.id === "lead-1");
  if (lead !== undefined) {
    found.push(
      insight(
        "budget_burn_risk",
        "medium",
        55,
        `Budget for ${lead.id} runs out in about ${pluralize(LEAD_RUNS_OUT_HOURS, "hour")}`,
        { kind: "agent", ref: lead.id },
        [{ metric: "usage_percent", value: percentOf(lead), threshold: WARNING_FRACTION * 100 }],
        ["em", "orchestrator"],
        [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: lead.id },
            effect: "read",
            reason: "Check the budget and its sub-agents",
          },
        ],
        { agentIds: [lead.id] }
      )
    );
  }
  const queue = reviews();
  if (queue.length > 0) {
    const oldest = Math.max(...queue.map((r) => r.waitingMinutes));
    found.push(
      insight(
        "review_queue_aging",
        "high",
        69,
        `${pluralize(queue.length, "review")} ${queue.length === 1 ? "has" : "have"} waited more than a day`,
        { kind: "repo", ref: "acme/app" },
        [
          { metric: "oldest_review_hours", value: Math.round(oldest / 60), threshold: 24 },
          { metric: "queue_depth", value: queue.length },
        ],
        ["reviewer", "em"],
        [
          {
            tool: "agent_work",
            args: { action: "get_review_queue" },
            effect: "read",
            reason: "List the work waiting for review, oldest first",
          },
        ],
        { agentIds: [...new Set(queue.map((r) => r.submittedBy))] }
      )
    );
  }
  found.push(
    insight(
      "pr_ci_red",
      "medium",
      48,
      "PR #240 has failing checks and a request for review",
      {
        kind: "pr",
        ref: "#240",
        title: "Add budget meter",
        url: "https://github.com/acme/app/pull/240",
      },
      [{ metric: "failing_checks", value: 2 }],
      ["reviewer", "pm"],
      [
        {
          tool: "manage_prs",
          args: { action: "get", prNumber: 240 },
          effect: "read",
          reason: "Open the pull request and its check results",
        },
      ],
      { agentIds: ["builder-2"] }
    ),
    insight(
      "rate_limit_pressure",
      "low",
      22,
      "GitHub API budget is at 61% for this hour",
      { kind: "repo", ref: "acme/app" },
      [{ metric: "graphql_remaining", value: 1950, threshold: 1000 }],
      ["em", "orchestrator", "exec"],
      [
        {
          tool: "system",
          args: { action: "health" },
          effect: "read",
          reason: "Check API quota and server health",
        },
      ]
    )
  );
  return found;
}

function digestFor(role: InsightRole): DashboardAttention {
  const items =
    role === "worker" || EMPTY
      ? []
      : insights()
          .filter((i) => i.roles.includes(role))
          .sort((a, b) => b.score - a.score);
  return {
    items,
    total: items.length,
    pageInfo: { hasMore: false },
    snapshot: { truncated: false, truncationNotes: [] },
    suppressed:
      EMPTY || role === "worker"
        ? { count: 0, byType: {} }
        : { count: 3, byType: { stalled_item: 2, throughput_drop: 1 } },
    warnings: [],
  };
}

const envelope = (caveats: string[] = []) => ({
  generatedAt: new Date().toISOString(),
  projectId: PROJECT,
  snapshot: { takenAt: ago(1), complete: true, truncation: {}, graphqlCost: 14 },
  caveats,
  nextActions: [],
});

function budgetSummary() {
  const owners = registry().map((a) => ({
    agentId: a.id,
    totalTokens: a.budgetTotal,
    usedTokens: a.budgetUsed,
    warningFraction: WARNING_FRACTION,
    ...(a.id === "lead-1" ? { projectedExhaustionAt: inDays(LEAD_RUNS_OUT_HOURS / 24) } : {}),
  }));
  return summarizeFleetBudget(owners, new Date());
}

function swarmSummary() {
  const agents = registry();
  const attention: SwarmAttention["attention"]["items"] = [];
  for (const a of agents) {
    if (isStale(a) && a.task !== undefined) {
      attention.push({
        agentId: a.id,
        reason: "stale",
        detail: `No heartbeat while holding #${a.task.number}`,
        sinceMinutes: a.heartbeatMinutesAgo,
        next: [
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale", dryRun: true },
            effect: "read",
            reason: "Preview the reclaim",
          },
        ],
      });
    }
    if (isExhausted(a)) {
      attention.push({
        agentId: a.id,
        reason: "budget_exhausted",
        detail: "Token budget is used up",
        next: [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: a.id },
            effect: "read",
            reason: "Inspect the budget",
          },
        ],
      });
    } else if (isWarning(a)) {
      attention.push({
        agentId: a.id,
        reason: "budget_warning",
        detail: `${percentOf(a)}% of the token budget is used`,
        next: [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: a.id },
            effect: "read",
            reason: "Inspect the budget",
          },
        ],
      });
    }
    if (a.status === "blocked") {
      attention.push({
        agentId: a.id,
        reason: "blocked",
        detail: `Waiting on #${BLOCKED_ON}`,
        sinceMinutes: a.heartbeatMinutesAgo,
        next: [
          {
            tool: "manage_issues",
            args: { action: "get", issueNumber: BLOCKED_ON },
            effect: "read",
            reason: "Read the blocker",
          },
        ],
      });
    }
  }
  const flagged = new Set(attention.map((row) => row.agentId));
  const queue = reviews();
  const reviewer = agents.find((a) => a.role === "reviewer");
  return {
    agentsTotal: agents.length,
    healthy: agents.filter((a) => !flagged.has(a.id)).length,
    fleet: {
      exhausted: agents.filter((a) => isExhausted(a)).length,
      stale: agents.filter((a) => !isExhausted(a) && isStale(a) && a.task !== undefined).length,
      blocked: agents.filter((a) => !isExhausted(a) && a.status === "blocked").length,
      working: agents.filter((a) => !isExhausted(a) && a.status === "working").length,
      idle: agents.filter((a) => !isExhausted(a) && a.status === "idle").length,
      offline: 0,
    },
    groups: [],
    attention: {
      items: attention,
      total: attention.length,
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary" as const,
    },
    reviewQueue: {
      depth: queue.length,
      ...(queue.length > 0
        ? { oldestMinutes: Math.max(...queue.map((r) => r.waitingMinutes)) }
        : {}),
      items: queue.map((r) => {
        const taskId = String(r.number);
        const reviewerId = reviewer?.id ?? "reviewer-1";
        return {
          taskId,
          number: r.number,
          title: r.title,
          url: `https://github.com/acme/app/pull/${r.number}`,
          waitingMinutes: r.waitingMinutes,
          submittedBy: r.submittedBy,
          next: [
            {
              tool: "agent_work",
              args: {
                action: "checkout_task",
                agentId: reviewerId,
                projectId: PROJECT,
                reviewQueue: true,
              },
              effect: "write" as const,
              reason: `Have ${reviewerId} take the next submitted task from the review queue.`,
            },
            {
              tool: "agent_work",
              args: { action: "validate_work_product", taskId },
              effect: "read" as const,
              reason: `Judge the work submitted for #${r.number} before deciding.`,
            },
            {
              tool: "agent_work",
              args: { action: "approve_task", reviewerId, taskId },
              effect: "write" as const,
              reason: `Approve #${r.number} once validation passes (reject_task with feedback otherwise).`,
            },
          ],
        };
      }),
    },
    unclaimedReady: EMPTY ? 0 : UNCLAIMED_READY,
  };
}

function fleet() {
  const { asOf: _asOf, ...budget } = budgetSummary();
  return { budget, swarm: swarmSummary() };
}

function state(role: InsightRole): DashboardState {
  if (FAILING) {
    const why = 'Fixture scenario "error": GitHub returned 502 Bad Gateway';
    return {
      projectId: PROJECT,
      role,
      asOf: new Date(started + drift() * 1000).toISOString(),
      attention: null,
      fleet: null,
      sprint: null,
      errors: { attention: why, fleet: why, sprint: why },
    };
  }
  const health = sprintHealth();
  return {
    projectId: PROJECT,
    role,
    asOf: new Date(started + drift() * 1000).toISOString(),
    attention: digestFor(role),
    fleet: fleet(),
    sprint: health === null ? null : { ...health, nextActions: sprintActions() },
    errors: {},
  };
}

function brief(name: DashboardBriefName): unknown {
  switch (name) {
    case "milestone_health": {
      if (EMPTY) return { ...envelope(), windowDays: 14, milestones: [] };
      const due = inDays(MILESTONE_DUE_DAYS);
      return {
        ...envelope(),
        windowDays: 14,
        milestones: [
          {
            milestone: { number: 4, title: "v2.1 Dashboard release", dueOn: due },
            verdict: "off_track",
            rationale: `${MILESTONE_OPEN} items open, projected ${MILESTONE_SLIP_DAYS} days after the due date.`,
            progress: {
              open: MILESTONE_OPEN,
              closed: MILESTONE_CLOSED,
              percent: Math.round((MILESTONE_CLOSED / (MILESTONE_OPEN + MILESTONE_CLOSED)) * 100),
            },
            projectedFinish: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS),
            slipDays: MILESTONE_SLIP_DAYS,
            throughputPerDay: 1.4,
            daysRemaining: MILESTONE_DUE_DAYS,
            nextActions: [
              {
                tool: "manage_milestones",
                args: { action: "get", milestoneNumber: 4 },
                effect: "read",
                reason: "Inspect the open items",
              },
            ],
          },
          {
            milestone: { number: 6, title: "v2.1.1 Hardening", dueOn: inDays(12) },
            verdict: "at_risk",
            rationale: "1 item open and nothing completed in the sampling window.",
            progress: { open: 1, closed: 5, percent: 83 },
            nextActions: [],
          },
          {
            milestone: { number: 5, title: "v2.2 Remote MCP", dueOn: inDays(30) },
            verdict: "on_track",
            rationale: "At 1.40 items/day the remaining 9 finish before the due date.",
            progress: { open: 9, closed: 3, percent: 25 },
            nextActions: [],
          },
          {
            milestone: { title: "Backlog grooming" },
            verdict: "unknown",
            rationale: "No due date set; cannot judge schedule.",
            progress: { open: 0, closed: 0, percent: 0 },
            nextActions: [],
          },
        ],
      };
    }
    case "release_readiness": {
      const unreviewed = reviews()[0];
      return {
        ...envelope(),
        readiness: {
          milestone: "v2.1 Dashboard release",
          checkedAt: new Date().toISOString(),
          ready: false,
          blocking: [
            {
              kind: "failing_ci",
              ref: "#240",
              reason: "2 required checks failing on Add budget meter",
              next: {
                tool: "manage_prs",
                args: { action: "get", prNumber: 240 },
                effect: "read",
                reason: "Open the failing checks",
              },
            },
            ...(unreviewed
              ? [
                  {
                    kind: "unreviewed_pr",
                    ref: `#${unreviewed.number}`,
                    reason: `No review after ${Math.round(unreviewed.waitingMinutes / 60)} hours`,
                  },
                ]
              : []),
            {
              kind: "open_issue",
              ref: `#${BLOCKED_ON}`,
              reason: `OAuth callback fails behind proxy (blocks 3 items)`,
            },
            { kind: "open_issue", ref: "#219", reason: "Dashboard role routing" },
            { kind: "missing_notes", ref: "v2.1", reason: "No release notes drafted" },
          ],
        },
      };
    }
    case "status_draft": {
      const health = sprintHealth();
      return {
        ...envelope(
          EMPTY ? [] : ["Sprint 14 has no estimates on 6 items; points are counted as 1 each."]
        ),
        draft: EMPTY
          ? {
              suggestedStatus: "ON_TRACK",
              rationale: ["Nothing is open and no sprint is running."],
              body: "## Shipped\n- Nothing this period\n",
            }
          : {
              suggestedStatus: "AT_RISK",
              rationale: [
                `Milestone v2.1 is projected ${pluralize(MILESTONE_SLIP_DAYS, "day")} late.`,
                health === null
                  ? "No sprint is running."
                  : `Sprint 14 is ${health.burndown.delta} points behind the ideal burndown.`,
              ],
              body: `## Shipped\n- Budget gate for agent checkout\n- Attention digest API\n\n## In flight\n- Dashboard UI (#219)\n\n## Risks\n- OAuth callback blocks three items (#${BLOCKED_ON})\n\n## Asks\n- Decide: cut scope or move v2.1 to ${dayMonth(inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS))}`,
              targetDate: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS).slice(0, 10),
            },
        ...(EMPTY
          ? {}
          : {
              delta: {
                since: { postedAt: ago(60 * 24 * 6), status: "ON_TRACK" },
                statusChange: { from: "ON_TRACK", to: "AT_RISK" },
                shipped: [fixtureRef(214, "Budget gate for agent checkout", "builder-2")],
                shippedTotal: 4,
                newRisks: ["milestone Milestone v2.1: projected 4 days late."],
                resolvedRisks: ["#198 CI is failure: flaky e2e"],
                slipped: [],
              },
            }),
        components: EMPTY
          ? []
          : [
              {
                subject: "Milestone v2.1",
                verdict: "off_track",
                rationale: `Projected ${pluralize(MILESTONE_SLIP_DAYS, "day")} late.`,
              },
              {
                subject: "Sprint 14",
                verdict: health?.verdict ?? "unknown",
                rationale: `${health?.burndown.delta ?? 0} points behind the ideal burndown.`,
              },
            ],
      };
    }
    case "sprint_health": {
      const health = sprintHealth();
      if (health === null) throw new Error("No sprint is running");
      return { ...envelope(), health, nextActions: sprintActions() };
    }
    case "swarm_attention":
      return {
        ...envelope(),
        swarm: { asOf: new Date().toISOString(), ...swarmSummary() },
      };
    case "fleet_budget":
      return { ...envelope(), fleet: budgetSummary() };
    case "exec_summary":
      return {
        ...envelope(),
        verdict: EMPTY ? "unknown" : "off_track",
        headline: EMPTY
          ? "No open milestone to judge."
          : `v2.1 Dashboard release will miss ${dayMonth(inDays(MILESTONE_DUE_DAYS))} by about ${pluralize(MILESTONE_SLIP_DAYS, "day")}`,
        reasons: EMPTY
          ? []
          : [`${MILESTONE_OPEN} items still open`, "Lead 1 will exhaust its budget"],
        ...(EMPTY
          ? {}
          : {
              milestone: {
                number: 4,
                title: "v2.1 Dashboard release",
                dueOn: inDays(MILESTONE_DUE_DAYS),
                forecastAt: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS),
                slipDays: MILESTONE_SLIP_DAYS,
              },
            }),
        spend: { usedTokens: 44600, totalTokens: 80000, burnPerDay: 5200 },
        decisions: [],
      };
    case "standup":
      return {
        ...envelope(),
        since: ago(60 * 24),
        shipped: EMPTY ? [] : [fixtureRef(238, "Heartbeat source field", "reviewer-1")],
        newlyBlocked: EMPTY ? [] : [fixtureRef(219, "Dashboard role routing", "lead-1")],
        newRisks: [],
        resolvedRisks: [],
        inReview: reviews().map((r) => fixtureRef(r.number, r.title, r.submittedBy)),
        decisionsNeeded: [],
      };
    case "capacity":
      return {
        ...envelope(),
        demand: EMPTY ? [] : [{ priority: "P1", readyCount: UNCLAIMED_READY, labels: ["ui"] }],
        supply: EMPTY
          ? []
          : [
              {
                role: "reviewer",
                idleAgents: 1,
                agentIds: ["reviewer-1"],
                capabilities: ["review"],
              },
            ],
        gaps: EMPTY ? [] : ['Ready work labelled "ui" has no idle agent with that capability.'],
        unassignable: [],
      };
    case "assignment_plan":
      return { ...envelope(), proposals: [], rebalance: [] };
    case "agent_scorecards":
      return {
        ...envelope(),
        agents: registry().map((a) => ({
          agentId: a.id,
          name: a.name,
          role: a.role,
          health: activityEntry(a).health.state,
          closed: a.completedToday,
          mergedPrs: a.completedToday,
          reworkCount: 0,
          tokensUsed: a.budgetUsed,
        })),
        window: { from: ago(60 * 24 * 14), to: new Date().toISOString(), days: 14 },
      };
    case "trends":
      return {
        ...envelope(),
        periodDays: 14,
        series: EMPTY
          ? []
          : Array.from({ length: 7 }, (_, i) => ({
              day: ago(60 * 24 * (6 - i)).slice(0, 10),
              open: 20 - i,
              closed: 10 + i,
              throughput: 1 + (i % 3),
            })),
        deltas: EMPTY ? {} : { open: -6, throughput: 1 },
      };
    case "backlog_health":
      return {
        ...envelope(),
        total: EMPTY ? 0 : 31,
        counts: EMPTY
          ? { unprioritized: 0, unestimated: 0, stale: 0, orphaned: 0 }
          : { unprioritized: 9, unestimated: 14, stale: 4, orphaned: 3 },
        top: { unprioritized: [], unestimated: [], stale: [], orphaned: [] },
      };
    case "prd_funnel":
      return { ...envelope(), prds: [] };
    case "critical_path":
      return {
        ...envelope(),
        path: [],
        totalEstimate: 0,
        unit: "items",
        cycles: [],
        unestimated: [],
      };
    case "bottlenecks":
      return { ...envelope(), stages: [] };
    case "sprint_plan_preview": {
      const proposed = EMPTY ? [] : ["#241", "#243", "#247"];
      return {
        ...envelope(EMPTY ? [] : ["3 items have no estimate and were sized 1."]),
        sprint: { id: "it-15", title: "Sprint 15" },
        plan: {
          unit: "points",
          velocity: {
            average: EMPTY ? 0 : 21,
            last: EMPTY ? undefined : 19,
            sprintsSampled: EMPTY ? 0 : 3,
          },
          capacity: EMPTY ? 0 : 21,
          carryOver: { refs: EMPTY ? [] : ["#219", "#231"], size: EMPTY ? 0 : 8 },
          proposed,
          deferred: EMPTY ? [] : ["#252", "#255"],
          committed: EMPTY ? 0 : 20,
          overcommit: { isOvercommitted: !EMPTY, by: EMPTY ? 0 : 6 },
        },
        exclusions: EMPTY
          ? []
          : [
              {
                ref: "#252",
                reason: "size 8 points exceeds the 1 left after carry-over and higher-ranked work.",
              },
              {
                ref: "#255",
                reason: "size 5 points exceeds the 1 left after carry-over and higher-ranked work.",
              },
            ],
        notReady: { blocked: EMPTY ? 0 : 4, claimed: EMPTY ? 0 : 2, inReview: EMPTY ? 0 : 1 },
        unestimated: EMPTY ? [] : ["#243", "#247", "#252"],
        nextActions: EMPTY
          ? []
          : [
              {
                tool: "manage_sprints",
                args: {
                  action: "add_issues",
                  projectId: PROJECT,
                  sprintId: "it-15",
                  issueIds: ["241", "243", "247"],
                },
                effect: "write",
                reason: 'Commit the 3 items that fit capacity 21 points to "Sprint 15".',
              },
            ],
      };
    }
    case "inflight_etas": {
      const items = EMPTY
        ? []
        : registry()
            .filter((a) => a.task !== undefined)
            .map((a) => {
              const spent = (a.task?.claimedMinutesAgo ?? 0) / 60;
              const p50 = 4;
              const p85 = 9;
              const pace =
                spent <= p50 ? "on_pace" : spent <= p85 ? "past_typical" : "past_slow_tail";
              const start = Date.now() - spent * 3_600_000;
              return {
                task: fixtureRef(a.task?.number ?? 0, a.task?.title ?? "", a.id),
                pace,
                startedAt: new Date(start).toISOString(),
                spentHours: Math.round(spent * 10) / 10,
                ...(pace === "past_slow_tail"
                  ? {}
                  : {
                      expectedAt: new Date(
                        start + (pace === "on_pace" ? p50 : p85) * 3_600_000
                      ).toISOString(),
                    }),
                slowTailAt: new Date(start + p85 * 3_600_000).toISOString(),
              };
            });
      return {
        ...envelope(),
        ...(EMPTY ? {} : { basis: { sampleSize: 14, windowDays: 30, p50Hours: 4, p85Hours: 9 } }),
        items,
        total: items.length,
        agents: items.map((i) => ({
          agentId: i.task.owner,
          items: 1,
          pastTypical: i.pace === "on_pace" ? 0 : 1,
          ...(i.expectedAt === undefined
            ? {}
            : { firstDoneAt: i.expectedAt, allDoneAt: i.expectedAt }),
        })),
      };
    }
    case "policy_vs_actual":
      return {
        ...envelope(),
        breached: EMPTY ? 0 : 2,
        rows: EMPTY
          ? []
          : [
              {
                key: "wip_limit",
                label: "Work in progress per owner",
                unit: "items",
                limit: 3,
                actual: 4,
                breaches: 1,
                status: "breached",
                overridden: true,
                offenders: [{ subject: "builder-2", value: 4 }],
              },
              {
                key: "review_sla",
                label: "Wait for a review verdict",
                unit: "hours",
                limit: 12,
                actual: 18.5,
                breaches: 2,
                status: "breached",
                overridden: true,
                offenders: [
                  {
                    subject: "#240",
                    value: 18.5,
                    ref: fixtureRef(240, "Retry policy for webhooks"),
                  },
                ],
              },
              {
                key: "stale_agent",
                label: "Agent silence while holding a claim",
                unit: "minutes",
                limit: 30,
                actual: 12,
                breaches: 0,
                status: "within",
                overridden: false,
                offenders: [],
              },
              {
                key: "rejection_loop",
                label: "Rejections on one item",
                unit: "rejections",
                limit: 2,
                breaches: 0,
                status: "idle",
                overridden: false,
                offenders: [],
              },
            ],
      };
    case "velocity_chart":
      return {
        ...envelope(),
        unit: "points",
        sprints: EMPTY
          ? []
          : [
              [34, 29],
              [36, 36],
              [32, 25],
              [38, 31],
              [30, 12],
            ].map(([committed, completed], i, all) => ({
              id: `it${i}`,
              title: `Sprint ${10 + i}`,
              startDate: new Date(Date.now() - (all.length - i) * 14 * 86_400_000)
                .toISOString()
                .slice(0, 10),
              endDate: new Date(Date.now() - (all.length - i - 1) * 14 * 86_400_000 - 86_400_000)
                .toISOString()
                .slice(0, 10),
              inProgress: i === all.length - 1,
              committed,
              completed,
            })),
        ...(EMPTY ? {} : { averageCompleted: 30.25 }),
      };
    case "burndown_chart": {
      if (EMPTY) return { ...envelope(["No sprint is running now."]) };
      const day = 86_400_000;
      const start = Date.now() - 6 * day;
      const remaining = [30, 28, 28, 25, 26, 21, 19];
      return {
        ...envelope(),
        burndown: {
          unit: "points",
          sprint: {
            id: "it4",
            title: "Sprint 14",
            startDate: new Date(start).toISOString().slice(0, 10),
            endDate: new Date(start + 13 * day).toISOString().slice(0, 10),
          },
          startScope: 30,
          days: Array.from({ length: 14 }, (_, i) => ({
            date: new Date(start + i * day).toISOString().slice(0, 10),
            ideal: Math.round(30 * (1 - (i + 1) / 14) * 100) / 100,
            ...(i < remaining.length ? { remaining: remaining[i], scope: i >= 4 ? 34 : 30 } : {}),
          })),
          scopeChanges: [{ date: new Date(start + 4 * day).toISOString().slice(0, 10), added: 4 }],
        },
      };
    }
    case "cycle_time_chart": {
      const hours = EMPTY ? [] : [3, 5, 6, 8, 9, 11, 12, 14, 15, 18, 22, 26, 31, 44, 70];
      return {
        ...envelope(),
        basis: "claimed",
        windowDays: 30,
        count: hours.length,
        skipped: EMPTY ? 0 : 2,
        ...(EMPTY ? {} : { p50Hours: 14, p85Hours: 31 }),
        hours,
      };
    }
    default:
      return envelope();
  }
}

const fixtureRef = (number: number, title: string, owner?: string) => ({
  number,
  title,
  url: `https://github.com/acme/app/issues/${number}`,
  ...(owner === undefined ? {} : { owner }),
});

const failing = (what: string): never => {
  throw new Error(`Fixture scenario "error": ${what} is unavailable`);
};

const FIXTURE_ISO = new Date(started).toISOString();

/** The open milestones, as the milestone service would list them. */
function fixtureMilestones(): Milestone[] {
  if (EMPTY) return [];
  const make = (
    number: number,
    title: string,
    dueInDays: number,
    open: number,
    closed: number
  ) => ({
    id: String(number),
    number,
    title,
    description: "",
    status: ResourceStatus.ACTIVE,
    dueDate: inDays(dueInDays),
    createdAt: FIXTURE_ISO,
    updatedAt: FIXTURE_ISO,
    url: `https://github.com/acme/app/milestone/${number}`,
    progress: {
      percent: Math.round((closed / (open + closed)) * 100),
      complete: closed,
      total: open + closed,
    },
  });
  return [
    make(4, "v2.1 Dashboard release", MILESTONE_DUE_DAYS, MILESTONE_OPEN, MILESTONE_CLOSED),
    make(6, "v2.1.1 Hardening", 12, 1, 5),
    make(5, "v2.2 Remote MCP", 30, 9, 3),
  ];
}

const fixtureSprint = (): Sprint | null =>
  EMPTY
    ? null
    : {
        id: "s14",
        title: "Sprint 14",
        description: "",
        startDate: ago(60 * 24 * 9).slice(0, 10),
        endDate: inDays(5).slice(0, 10),
        status: ResourceStatus.ACTIVE,
        issues: [],
        createdAt: FIXTURE_ISO,
        updatedAt: FIXTURE_ISO,
      };

const activityEntry = (a: FixtureAgent): AgentActivityEntry => ({
  agent: {
    id: a.id,
    name: a.name,
    role: a.role as AgentActivityEntry["agent"]["role"],
    runtime: a.runtime as AgentActivityEntry["agent"]["runtime"],
    status: a.status,
  },
  ...(a.task
    ? {
        currentTask: {
          issueId: String(a.task.number),
          issueNumber: a.task.number,
          title: a.task.title,
          claimedAt: ago(a.task.claimedMinutesAgo),
        },
      }
    : {}),
  lastHeartbeat: ago(a.heartbeatMinutesAgo),
  isStale: isStale(a),
  health: classifyAgentHealth(
    {
      status: a.status,
      role: a.role,
      ...(a.task ? { currentTaskId: String(a.task.number) } : {}),
      lastSeenAt: ago(a.heartbeatMinutesAgo),
      budgetExhausted: isExhausted(a),
    },
    { now: Date.now(), staleLimitMinutes: STALE_AFTER_MINUTES }
  ),
  budgetStatus: {
    usagePercent: percentOf(a),
    isWarning: isWarning(a),
    isExhausted: isExhausted(a),
  },
  completedToday: a.completedToday,
});

const eventStore = new EventStore();

/**
 * The real DashboardApi over fixture services: route validation, project resolution, the
 * release_readiness default and every error mapping are the server's own code.
 */
const api = new DashboardApi({
  config: {
    owner: "acme",
    repo: "app",
    defaultProjectId: PROJECT,
    version: "0.0.0-fixture",
    features: { agui: true, dashboard: true },
  },
  repoAllowList: () => ["acme/*"],
  snapshots: () => ({
    take: async () => {
      if (FAILING) failing("the project snapshot");
      const held = registry().flatMap((a) =>
        a.task ? [{ number: a.task.number, statusEnteredAt: ago(a.task.claimedMinutesAgo) }] : []
      );
      const waiting = reviews().map((r) => ({
        number: r.number,
        statusEnteredAt: ago(r.waitingMinutes),
      }));
      return { items: [...held, ...waiting] } as never;
    },
  }),
  auth: () => ({ authMode: "token", actor: "shared-token" }),
  actionPolicy: () => ({ readOnly: false, deny: [] }),
  reclaimEnabled: () => true,
  opsPolicy: () => ({
    get: async () => {
      const document = defaultOpsPolicyDocument(new Date());
      return {
        ...document,
        insights: { ...document.insights, thresholds: { wipLimit: 3, reviewQueueHours: 12 } },
      };
    },
  }),
  briefs: () => {
    const run = async (name: DashboardBriefName) => {
      if (FAILING) failing(`the ${name} brief`);
      return brief(name) as never;
    };
    return {
      sprintHealth: () => run("sprint_health"),
      milestoneHealth: () => run("milestone_health"),
      statusUpdateDraft: () => run("status_draft"),
      sprintPlanPreview: () => run("sprint_plan_preview"),
      swarmAttention: () => run("swarm_attention"),
      fleetBudget: () => run("fleet_budget"),
      execSummary: () => run("exec_summary"),
      standup: () => run("standup"),
      capacity: () => run("capacity"),
      assignmentPlan: () => run("assignment_plan"),
      agentScorecards: () => run("agent_scorecards"),
      trends: () => run("trends"),
      backlogHealth: () => run("backlog_health"),
      prdFunnel: () => run("prd_funnel"),
      criticalPath: () => run("critical_path"),
      bottlenecks: () => run("bottlenecks"),
      inflightEtas: () => run("inflight_etas"),
      policyVsActual: () => run("policy_vs_actual"),
      velocityChart: () => run("velocity_chart"),
      burndownChart: () => run("burndown_chart"),
      cycleTimeChart: () => run("cycle_time_chart"),
      reviewQueue: async () => {
        if (FAILING) failing("the review queue");
        const items = reviews().map((r) => ({
          task: fixtureRef(r.number, r.title, r.submittedBy),
          submitter: r.submittedBy,
          submittedAt: ago(r.waitingMinutes),
          waitMinutes: r.waitingMinutes,
          slaMinutes: 1440,
          overSla: r.waitingMinutes > 1440,
          reworkCount: r.number === 240 ? 2 : 0,
          pr: {
            number: r.number + 100,
            url: `https://github.com/acme/app/pull/${r.number + 100}`,
            mergeable: r.number !== 240,
            blockers:
              r.number === 240 ? [{ code: "ci_failing" as const, reason: "CI is failure." }] : [],
          },
        }));
        return {
          ...envelope(),
          slaHours: 24,
          slaMinutes: 1440,
          total: items.length,
          overSla: items.filter((i) => i.overSla).length,
          items,
        } as never;
      },
      milestoneItems: async (_projectId, number) => {
        if (FAILING) failing("the milestone items");
        const found = fixtureMilestones().find((m) => m.number === number);
        if (!found) throw new ResourceNotFoundError(ResourceType.MILESTONE, String(number));
        const open = found.progress ? found.progress.total - found.progress.complete : 0;
        const closed = found.progress?.complete ?? 0;
        const item = (
          n: number,
          title: string,
          owner: string,
          ageHours: number,
          reason?: string
        ) => ({
          number: n,
          title,
          owner,
          ageHours,
          ...(reason === undefined ? {} : { reason }),
        });
        return {
          ...envelope(),
          milestone: { number: found.number, title: found.title, dueOn: found.dueDate },
          counts: { open, closed, total: open + closed },
          groups: {
            blocked:
              found.number === 4
                ? [item(219, "Dashboard role routing", "lead-1", 30, `blocked by #${BLOCKED_ON}`)]
                : [],
            unclaimed: [],
            inReview:
              found.number === 4
                ? reviews().map((r) =>
                    item(r.number, r.title, r.submittedBy, Math.round(r.waitingMinutes / 60))
                  )
                : [],
            idle: [],
            inProgress:
              found.number === 4 ? [item(231, "Budget meter component", "builder-2", 4)] : [],
          },
          closed: [item(238, "Heartbeat source field", "reviewer-1", 20)],
          blockedByCause:
            found.number === 4
              ? [
                  {
                    cause: "dependency" as const,
                    root: `#${BLOCKED_ON}`,
                    blocked: [fixtureRef(219, "Dashboard role routing", "lead-1")],
                  },
                ]
              : [],
          truncated: false,
        } as never;
      },
      releaseReadiness: async (_projectId, ref) => {
        if (FAILING) failing("the release_readiness brief");
        const found = fixtureMilestones().find(
          (m) => m.number === Number(ref) || m.title.toLowerCase() === String(ref).toLowerCase()
        );
        if (!found) throw new ResourceNotFoundError(ResourceType.MILESTONE, String(ref));
        if (found.number === 4) return brief("release_readiness") as never;
        const open = found.progress ? found.progress.total - found.progress.complete : 0;
        return {
          ...envelope(),
          readiness: buildReleaseReadiness(
            open === 0
              ? []
              : [
                  {
                    kind: "open_issue" as const,
                    ref: `milestone:${found.number}`,
                    reason: `${pluralize(open, "issue")} still open in "${found.title}"`,
                  },
                ],
            new Date(),
            found.title
          ),
        } as never;
      },
    };
  },
  insights: () => ({
    list: async ({ projectId, role }) => {
      if (FAILING) failing("the attention digest");
      return {
        role,
        generatedAt: new Date().toISOString(),
        projectId,
        ...digestFor(role),
        snapshot: { takenAt: ago(1), truncated: false, truncationNotes: [] },
      } as never;
    },
    listAll: async () => {
      if (FAILING) failing("the insights list");
      return insights();
    },
    ack: async () => failing("insight writes"),
    snooze: async () => failing("insight writes"),
    unsnooze: async () => failing("insight writes"),
    listAllPage: async (_projectId, page) => {
      if (FAILING) failing("the insights list");
      return pageOfArray(
        insights().sort((a, b) => b.score - a.score),
        page
      );
    },
  }),
  issues: () => ({
    getIssue: async (id) => {
      if (FAILING) failing("the issue");
      const number = Number(id);
      const held = registry().find((a) => a.task?.number === number);
      const title = held?.task?.title ?? reviews().find((r) => r.number === number)?.title;
      if (title === undefined) return null;
      return {
        id: `I_${number}`,
        number,
        title,
        description: "",
        status: ResourceStatus.ACTIVE,
        assignees: [],
        labels: [],
        createdAt: FIXTURE_ISO,
        updatedAt: FIXTURE_ISO,
        url: `https://github.com/acme/app/issues/${number}`,
      } as never;
    },
    listIssueCommentsPage: async (options) =>
      pageOfArray([], { limit: options.limit, cursor: options.cursor }),
  }),
  projects: () => ({
    listProjectsPage: async (options) => {
      if (FAILING) failing("the project list");
      return pageOfArray([{ id: PROJECT, title: "Acme board" } as never], {
        limit: options.limit,
        cursor: options.cursor,
      });
    },
  }),
  agents: () => ({
    listAgentsPage: async ({ limit, cursor }) => {
      if (FAILING) failing("the agent registry");
      return pageOfArray(
        registry().map(
          (a) =>
            ({
              id: a.id,
              name: a.name,
              role: a.role,
              runtime: a.runtime,
              status: a.status,
              ...(a.task ? { currentTaskId: String(a.task.number) } : {}),
            }) as never
        ),
        { limit, cursor }
      );
    },
    listWorkProductsPage: async ({ limit, cursor }) => pageOfArray([], { limit, cursor }),
    activityPage: async ({ includeOffline, limit, cursor }) => {
      if (FAILING) failing("the agent registry");
      const rows = registry().map(activityEntry);
      return pageOfArray(
        includeOffline ? rows : rows.filter((r) => r.agent.status !== ("offline" as string)),
        { limit, cursor }
      );
    },
    getAgentState: async (agentId) => {
      if (FAILING) failing("the agent registry");
      const a = registry().find((r) => r.id === agentId);
      if (!a) return undefined;
      const entry = activityEntry(a);
      return {
        agent: { ...entry.agent, capabilities: [] },
        task: a.task
          ? { taskId: String(a.task.number), issueNumber: a.task.number, title: a.task.title }
          : null,
        budget: null,
        heartbeat: {
          lastHeartbeat: entry.lastHeartbeat,
          staleAfterMinutes: STALE_AFTER_MINUTES,
          isStale: entry.isStale,
        },
        caveats: [],
      } as never;
    },
  }),
  sprints: () => ({
    listSprintsPage: async (options) => {
      if (FAILING) failing("the sprint list");
      const current = fixtureSprint();
      return pageOfArray(current ? [current] : [], options);
    },
    getCurrentSprint: async () => {
      if (FAILING) failing("the current sprint");
      return fixtureSprint();
    },
  }),
  milestones: () => ({
    listMilestonesPage: async (options) => {
      if (FAILING) failing("the milestone list");
      return pageOfArray(fixtureMilestones(), options);
    },
    getMilestoneMetrics: async (id) => {
      if (FAILING) failing("the milestone metrics");
      const found = fixtureMilestones().find((m) => String(m.number) === id);
      if (!found) throw new ResourceNotFoundError(ResourceType.MILESTONE, id);
      const total = found.progress?.total ?? 0;
      const closed = found.progress?.complete ?? 0;
      const daysRemaining = Math.round(
        ((Date.parse(found.dueDate ?? "") || Date.now()) - Date.now()) / 86_400_000
      );
      return {
        id: found.id,
        title: found.title,
        dueDate: found.dueDate,
        openIssues: total - closed,
        closedIssues: closed,
        totalIssues: total,
        completionPercentage: found.progress?.percent ?? 0,
        status: found.status,
        isOverdue: daysRemaining < 0,
        isAtRisk: found.number === 4,
        daysRemaining,
      };
    },
  }),
  events: () => eventStore,
  audit: () => ({
    enabled: false,
    queryPage: async () => failing("the audit log"),
    trackMutation: async () => failing("the audit log"),
  }),
  auditSummary: () => ({ summarize: async () => failing("the audit log") }),
  setup: () =>
    new SetupReadinessService({
      doctor: {
        run: async () => ({
          status: "ok" as const,
          checkedAt: new Date().toISOString(),
          checks: {} as never,
          findings: [],
        }),
      },
      context: () => ({
        projectId: PROJECT,
        eventsEnabled: false,
        dashboardEnabled: true,
        dashboardUiBuilt: true,
        mcpHttpEnabled: false,
        inboundAuth: "token",
        allowUnauthenticated: false,
      }),
    }),
  doctor: () => ({
    run: async () => ({
      status: "ok" as const,
      checkedAt: new Date().toISOString(),
      checks: {} as never,
      findings: [],
    }),
  }),
});

class FixtureAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === `Bearer ${TOKEN}`)
      return { ok: true, method: "shared-bearer", subject: "fixture" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

const server = new HttpServer(
  {} as unknown as GitHubWebhookHandler,
  new EventSubscriptionManager(),
  eventStore,
  {
    port: PORT,
    host: "127.0.0.1",
    enableSSE: false,
    trustedProxies: [],
    allowedOrigins: "",
    credentialsConfigured: true,
    dashboardApi: api,
    agui: {
      source: {
        compute: async (_projectId, role) => {
          tick += 1;
          return state(role);
        },
      },
      defaultProjectId: PROJECT,
      debounceMs: 100,
      refreshMs: 6000,
      keepAliveMs: 15000,
      maxQueue: 100,
    },
  },
  undefined,
  undefined,
  new FixtureAuthenticator()
);

await server.start();
process.stderr.write(`UI fixture server: http://127.0.0.1:${PORT}/ui/ (token: ${TOKEN})\n`);
