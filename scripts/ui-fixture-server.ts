/**
 * Serves the real HttpServer (dashboard API, AG-UI stream, built /ui) over fixture
 * data, so the SPA can be developed and checked without GitHub.
 *
 *   pnpm run build:ui && pnpm run dev:ui:fixture
 *   open http://127.0.0.1:3901/ui/   (token: fixture-token)
 *
 * The live state drifts every few seconds (budgets climb, a stale agent recovers)
 * so STATE_DELTA handling is visible. Fixture mode only: nothing here talks to GitHub.
 */
import "reflect-metadata";
import type { DashboardBriefName, DashboardMeta } from "../src/domain/dashboard/api";
import type { DashboardState } from "../src/domain/dashboard/state";
import {
  INSIGHT_FAMILY_BY_TYPE,
  type Insight,
  type InsightRole,
} from "../src/domain/insights/types";
import type { DashboardApi } from "../src/infrastructure/dashboard/DashboardApi";
import { EventStore } from "../src/infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../src/infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../src/infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../src/infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../src/infrastructure/http/HttpServer";

const PORT = Number(process.env.FIXTURE_PORT ?? 3901);
const TOKEN = "fixture-token";
const PROJECT = "PVT_fixture";
const started = Date.now();

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

let tick = 0;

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
  return [
    insight(
      "milestone_at_risk",
      "critical",
      91,
      "Milestone v2.1 will miss 14 Jan by about 6 days",
      {
        kind: "milestone",
        ref: "v2.1",
        title: "Dashboard release",
        url: "https://github.com/acme/app/milestone/4",
      },
      [
        { metric: "projected_slip_days", value: 6, threshold: 3 },
        { metric: "open_items", value: 14, window: "14d" },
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
          args: { action: "update", milestoneNumber: 4, dueOn: inDays(10).slice(0, 10) },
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
      "Three issues are blocked behind #212 (OAuth callback)",
      {
        kind: "issue",
        ref: "#212",
        title: "OAuth callback fails behind proxy",
        url: "https://github.com/acme/app/issues/212",
      },
      [
        { metric: "blocked_items", value: 3 },
        { metric: "blocked_for_days", value: 5, threshold: 2 },
      ],
      ["exec", "pm", "em", "orchestrator"],
      [
        {
          tool: "manage_issues",
          args: { action: "get", issueNumber: 212 },
          effect: "read",
          reason: "Read the blocker and its dependents",
        },
      ]
    ),
    insight(
      "agent_stale",
      "high",
      72,
      "Agent builder-2 has not reported in for 47 minutes",
      { kind: "agent", ref: "builder-2" },
      [{ metric: "minutes_since_heartbeat", value: 47, threshold: 30 }],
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
          reason: "Release the stale claim so another agent can take #231",
        },
      ]
    ),
    insight(
      "budget_burn_risk",
      "medium",
      55,
      "Budget for lead-1 runs out in about 3 hours",
      { kind: "agent", ref: "lead-1" },
      [{ metric: "usage_percent", value: 82 + tick, threshold: 80 }],
      ["em", "orchestrator"],
      [
        {
          tool: "agent_manage",
          args: { action: "get_budget", agentId: "lead-1" },
          effect: "read",
          reason: "Check the budget and its sub-agents",
        },
      ]
    ),
    insight(
      "review_queue_aging",
      "high",
      69,
      "Four reviews have waited more than a day",
      { kind: "repo", ref: "acme/app" },
      [
        { metric: "oldest_review_hours", value: 31, threshold: 24 },
        { metric: "queue_depth", value: 4 },
      ],
      ["reviewer", "em"],
      [
        {
          tool: "agent_work",
          args: { action: "get_review_queue" },
          effect: "read",
          reason: "List the work waiting for review, oldest first",
        },
      ]
    ),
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
      ]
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
    ),
  ];
}

function digestFor(role: InsightRole): {
  items: Insight[];
  suppressed: { count: number; byType: Record<string, number> };
  warnings: string[];
} {
  const items = insights()
    .filter((i) => i.roles.includes(role))
    .sort((a, b) => b.score - a.score);
  return role === "worker"
    ? { items: [], suppressed: { count: 0, byType: {} }, warnings: [] }
    : {
        items,
        suppressed: { count: 3, byType: { stalled_item: 2, throughput_drop: 1 } },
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

function fleet() {
  const used = 8200 + tick * 450;
  return {
    budget: {
      totalTokens: 20000,
      usedTokens: used + 14100,
      usagePercent: Math.round(((used + 14100) / 40000) * 1000) / 10,
      warning: 1,
      exhausted: 1,
      owners: [
        {
          agentId: "scout-3",
          totalTokens: 20000,
          usedTokens: 20000,
          usagePercent: 100,
          state: "exhausted" as const,
        },
        {
          agentId: "lead-1",
          totalTokens: 20000,
          usedTokens: Math.min(19000, 16400 + tick * 150),
          usagePercent: Math.round((Math.min(19000, 16400 + tick * 150) / 20000) * 1000) / 10,
          state: "warning" as const,
          projectedExhaustionAt: inDays(0.15),
        },
        {
          agentId: "builder-2",
          totalTokens: 20000,
          usedTokens: 5200,
          usagePercent: 26,
          state: "ok" as const,
        },
      ],
    },
    swarm: {
      agentsTotal: 6,
      healthy: 3 + (tick > 3 ? 1 : 0),
      attention: [
        {
          agentId: "builder-2",
          reason: "stale" as const,
          detail: "No heartbeat while holding #231",
          sinceMinutes: 47,
          next: [
            {
              tool: "agent_manage",
              args: { action: "reclaim_stale", dryRun: true },
              effect: "read" as const,
              reason: "Preview the reclaim",
            },
          ],
        },
        {
          agentId: "scout-3",
          reason: "budget_exhausted" as const,
          detail: "Token budget is used up",
          next: [
            {
              tool: "agent_manage",
              args: { action: "get_budget", agentId: "scout-3" },
              effect: "read" as const,
              reason: "Inspect the budget",
            },
          ],
        },
        {
          agentId: "scout-3",
          reason: "blocked" as const,
          detail: "Waiting on #212",
          sinceMinutes: 190,
          next: [
            {
              tool: "agent_manage",
              args: { action: "get_budget", agentId: "scout-3" },
              effect: "read" as const,
              reason: "Inspect the budget",
            },
          ],
        },
      ],
      reviewQueue: { depth: 4, oldestMinutes: 1860 },
      unclaimedReady: 5,
    },
  };
}

function state(role: InsightRole): DashboardState {
  const f = fleet();
  return {
    projectId: PROJECT,
    role,
    asOf: new Date(started + tick * 1000).toISOString(),
    attention: digestFor(role),
    fleet: f,
    sprint: sprintHealth(),
    errors: {},
  };
}

function sprintHealth() {
  return {
    sprint: { id: "s14", title: "Sprint 14", startsAt: ago(60 * 24 * 6), endsAt: inDays(8) },
    unit: "points" as const,
    verdict: "at_risk" as const,
    rationale: "9 points behind the ideal burndown (23 remain, ideal 14).",
    scope: 48,
    completed: 25,
    remaining: 23,
    scopeAdded: 6,
    scopeRemoved: 2,
    burndown: { idealRemaining: 14, delta: 9, verdict: "at_risk" as const },
    daysLeft: 8,
    projectedSpill: 7,
  };
}

function brief(name: DashboardBriefName): unknown {
  switch (name) {
    case "milestone_health":
      return {
        ...envelope(),
        windowDays: 14,
        milestones: [
          {
            milestone: { number: 4, title: "v2.1 Dashboard release", dueOn: inDays(-0.2) },
            verdict: "off_track",
            rationale: "14 item(s) open, projected 6 day(s) after the due date.",
            progress: { open: 14, closed: 22, percent: 61 },
            projectedFinish: inDays(6),
            slipDays: 6,
            throughputPerDay: 1.4,
            daysRemaining: 0,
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
    case "release_readiness":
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
            { kind: "unreviewed_pr", ref: "#244", reason: "No review after 31 hours" },
            {
              kind: "open_issue",
              ref: "#212",
              reason: "OAuth callback fails behind proxy (blocks 3 items)",
            },
            { kind: "open_issue", ref: "#219", reason: "Dashboard role routing" },
            { kind: "missing_notes", ref: "v2.1", reason: "No release notes drafted" },
          ],
        },
      };
    case "status_draft":
      return {
        ...envelope(["Sprint 14 has no estimates on 6 items; points are counted as 1 each."]),
        draft: {
          suggestedStatus: "AT_RISK",
          rationale: [
            "Milestone v2.1 is projected 6 days late.",
            "Sprint 14 is 9 points behind the ideal burndown.",
          ],
          body: "## Shipped\n- Budget gate for agent checkout\n- Attention digest API\n\n## In flight\n- Dashboard UI (#219)\n\n## Risks\n- OAuth callback blocks three items (#212)\n\n## Asks\n- Decide: cut scope or move v2.1 to 24 Jan",
          targetDate: inDays(10).slice(0, 10),
        },
        components: [
          { subject: "Milestone v2.1", verdict: "off_track", rationale: "Projected 6 days late." },
          {
            subject: "Sprint 14",
            verdict: "at_risk",
            rationale: "9 points behind the ideal burndown.",
          },
        ],
      };
    case "sprint_health":
      return { ...envelope(), health: sprintHealth() };
    case "swarm_attention": {
      const { swarm } = fleet();
      return { ...envelope(), swarm: { asOf: new Date().toISOString(), ...swarm } };
    }
    case "fleet_budget": {
      const { budget } = fleet();
      return { ...envelope(), fleet: { asOf: new Date().toISOString(), ...budget } };
    }
    default:
      return envelope();
  }
}

const agents = [
  {
    agent: {
      id: "lead-1",
      name: "Lead 1",
      role: "general",
      runtime: "claude-code",
      status: "working",
    },
    currentTask: {
      issueId: "I_1",
      issueNumber: 219,
      title: "Dashboard role routing",
      progress: 60,
      claimedAt: ago(130),
    },
    lastHeartbeat: ago(2),
    isStale: false,
    budgetStatus: { usagePercent: 82, isWarning: true, isExhausted: false },
    completedToday: 3,
  },
  {
    agent: {
      id: "builder-2",
      name: "Builder 2",
      role: "engineer",
      runtime: "codex",
      status: "working",
    },
    currentTask: {
      issueId: "I_2",
      issueNumber: 231,
      title: "Budget meter component",
      claimedAt: ago(220),
    },
    lastHeartbeat: ago(47),
    isStale: true,
    budgetStatus: { usagePercent: 26, isWarning: false, isExhausted: false },
    completedToday: 1,
  },
  {
    agent: { id: "scout-3", name: "Scout 3", role: "qa", runtime: "cli", status: "blocked" },
    lastHeartbeat: ago(190),
    isStale: true,
    budgetStatus: { usagePercent: 100, isWarning: true, isExhausted: true },
    completedToday: 0,
  },
  {
    agent: {
      id: "reviewer-1",
      name: "Reviewer 1",
      role: "reviewer",
      runtime: "claude-code",
      status: "idle",
    },
    lastHeartbeat: ago(1),
    isStale: false,
    completedToday: 5,
  },
];

const api = {
  resolveProjectId: (requested?: string) => requested || PROJECT,
  meta: (): DashboardMeta => ({
    owner: "acme",
    repo: "app",
    projectId: PROJECT,
    version: "0.0.0-fixture",
    roles: ["exec", "pm", "em", "orchestrator", "worker", "reviewer"],
    features: { agui: true, dashboard: true },
  }),
  attention: async (projectId: string, role: InsightRole) => ({
    role,
    generatedAt: new Date().toISOString(),
    projectId,
    snapshot: { takenAt: ago(1), truncated: false, truncationNotes: [] },
    ...digestFor(role),
  }),
  brief: async (name: DashboardBriefName) => brief(name),
  agents: async () => ({
    items: agents,
    total: agents.length,
    pageInfo: { hasMore: false },
    truncated: false,
    view: "summary",
  }),
};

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
  new EventStore(),
  {
    port: PORT,
    host: "127.0.0.1",
    enableSSE: false,
    trustedProxies: [],
    allowedOrigins: "",
    credentialsConfigured: true,
    dashboardApi: api as unknown as DashboardApi,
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
