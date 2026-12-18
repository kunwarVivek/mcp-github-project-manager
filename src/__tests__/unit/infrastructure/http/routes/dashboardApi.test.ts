import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nock from "nock";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import type { Agent, BudgetStatus } from "../../../../../domain/agent-orchestration-types";
import { listFromRestPage, restPageFromCursor } from "../../../../../domain/contract/paging";
import type { DashboardCloudEvent } from "../../../../../domain/dashboard/api";
import {
  GitHubApiError,
  RateLimitError,
  ResourceNotFoundError,
} from "../../../../../domain/errors";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../../domain/insights/state";
import type { InsightStateDocument } from "../../../../../domain/insights/types";
import { MCPErrorCode } from "../../../../../domain/mcp-types";
import { defaultOpsPolicyDocument } from "../../../../../domain/policy";
import { ResourceStatus, ResourceType } from "../../../../../domain/resource-types";
import type { Issue, Milestone, Project, Sprint } from "../../../../../domain/types";
import { DashboardApi } from "../../../../../infrastructure/dashboard/DashboardApi";
import { EventStore } from "../../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../../infrastructure/events/GitHubWebhookHandler";
import { ProjectScopeGuard } from "../../../../../infrastructure/github/ProjectScopeGuard";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../../infrastructure/http/HttpServer";
import type { ILogger } from "../../../../../infrastructure/logger/index";
import {
  createMutationAuditLog,
  type MutationAuditLog,
} from "../../../../../infrastructure/observability/MutationAuditLog";
import type { SecurityAuditLog } from "../../../../../infrastructure/observability/SecurityAuditLog";
import { AgentQueryService, pageOfArray } from "../../../../../services/agent/AgentQueryService";
import { BriefService } from "../../../../../services/briefs/BriefService";
import { InsightService } from "../../../../../services/insights/InsightService";
import { AuditSummaryService } from "../../../../../services/ops/AuditSummaryService";
import { SetupReadinessService } from "../../../../../services/ops/SetupReadinessService";
import { mapErrorToMCPError } from "../../../../../services/utils/ErrorMapper";
import { InMemoryAgentStore } from "../../../../helpers/InMemoryAgentStore";
import {
  ago,
  healthySnapshot,
  item,
  NOW,
  agent as snapshotAgent,
  pr as snapshotPr,
} from "../../../services/insights/snapshotFixture";

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
/** A GitHub-PAT-shaped string; the audit view must never show it. */
const FAKE_PAT = `ghp_${"a1B2".repeat(9)}`;
const AUTH = { Authorization: "Bearer good" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };

class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "dash" };
    // A credential that carries no subject: the audit actor falls back to the shared-token principal.
    if (header === "Bearer nosub") return { ok: true, method: "shared-bearer" };
    // OAuth callers: read scopes only, read + the default write scope, read + a custom write scope.
    if (header === "Bearer oauth-read")
      return { ok: true, method: "oauth", subject: "alice", scopes: ["events:read"] };
    if (header === "Bearer oauth-write")
      return {
        ok: true,
        method: "oauth",
        subject: "alice",
        scopes: ["events:read", "dashboard:write"],
      };
    if (header === "Bearer oauth-custom")
      return { ok: true, method: "oauth", subject: "alice", scopes: ["pm:write"] };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

class MemoryInsightState {
  doc: InsightStateDocument = emptyInsightState(NOW);
  async read(_projectId: string) {
    return structuredClone(this.doc);
  }
  async update(_projectId: string, mutator: (fresh: InsightStateDocument) => InsightStateDocument) {
    this.doc = mutator(structuredClone(this.doc));
    return this.doc;
  }
}

/** A project with a rate-limit warning and a rejection loop: two insights, plus a sprint and a milestone. */
function troubledSnapshot(): ProjectSnapshot {
  const base = healthySnapshot();
  return {
    ...base,
    meta: { ...base.meta, rateLimitRemaining: 100, rateLimitLimit: 5000 },
    items: [...base.items, item({ number: 470, rejectionCount: 3 })],
  };
}

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `Agent ${id}`,
    role: "worker",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: NOW.toISOString(),
    ...over,
  } as Agent;
}

function budget(agentId: string): BudgetStatus {
  return {
    agentId,
    agentName: agentId,
    totalTokens: 1000,
    meteredTokens: 0,
    reportedTokens: 100,
    usedTokens: 100,
    remainingTokens: 900,
    usagePercent: 10,
    isWarning: false,
    isExhausted: false,
  };
}

function sprint(id: string): Sprint {
  return {
    id,
    title: `Sprint ${id}`,
    description: "",
    startDate: "2026-03-09",
    endDate: "2026-03-23",
    status: ResourceStatus.ACTIVE,
    issues: [],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

function milestone(number: number, status: Milestone["status"] = "open"): Milestone {
  return {
    id: String(number),
    number,
    title: `M${number}`,
    description: "",
    status,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    url: `https://github.com/o/r/milestone/${number}`,
  };
}

describe("dashboard JSON API (/api/v1)", () => {
  const servers: HttpServer[] = [];
  let tmp: string;
  let events: EventStore;
  let agents: InMemoryAgentStore;
  let sprints: Sprint[];
  let currentSprint: Sprint | null;
  let milestones: Milestone[];
  let sprintFailure: Error | undefined;
  let issueFailure: Error | undefined;
  let milestoneStatusSeen: string | undefined;
  let doctorRun: Mock;
  let auditEnabled: boolean;
  let auditLog: MutationAuditLog;
  let snapshot: ProjectSnapshot;
  let readOnly: boolean;
  let deny: string[];
  let issues: Map<number, Issue>;
  let projects: Project[];
  /** Project ids whose owner the fake GitHub reports as a foreign login. */
  let foreignProjects: Set<string>;
  let comments: Map<number, { body: string; createdAt: string }[]>;
  let historyDays: unknown[];

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "dashboard-api-"));
    events = new EventStore(
      { storageDirectory: join(tmp, "events"), enableCompression: false },
      logger
    );
    agents = new InMemoryAgentStore([]);
    sprints = [];
    currentSprint = null;
    milestones = [];
    sprintFailure = undefined;
    issueFailure = undefined;
    milestoneStatusSeen = undefined;
    auditEnabled = true;
    auditLog = createMutationAuditLog({ enabled: true, path: join(tmp, "audit.jsonl") });
    doctorRun = vi.fn(async () => ({
      status: "ok",
      checkedAt: NOW.toISOString(),
      checks: {},
      findings: [],
    }));
    snapshot = troubledSnapshot();
    readOnly = false;
    deny = [];
    issues = new Map();
    projects = [];
    foreignProjects = new Set();
    comments = new Map();
    historyDays = [];
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
    await auditLog.close();
    await rm(tmp, { recursive: true, force: true });
  });

  function buildApi(defaultProjectId: string): DashboardApi {
    const snapshots = {
      take: async (projectId: string) => ({ ...snapshot, meta: { ...snapshot.meta, projectId } }),
    };
    const insights = new InsightService({
      snapshots,
      state: new MemoryInsightState(),
      now: () => NOW,
    });
    const briefs = new BriefService({
      snapshots,
      now: () => NOW,
      history: { series: async () => historyDays as never },
    });
    const queries = new AgentQueryService({
      factory: {
        getConfig: () => ({ owner: "o", repo: "r" }) as never,
        getOctokit: () =>
          ({
            rest: {
              issues: {
                get: async ({ issue_number }: { issue_number: number }) => ({
                  data: {
                    title: `Live title of #${issue_number}`,
                    html_url: `https://github.com/o/r/issues/${issue_number}`,
                    state: "open",
                  },
                }),
              },
            },
          }) as never,
      },
      store: agents as never,
      budgets: { getBudgetStatus: async (id: string) => budget(id) },
      heartbeats: { resolve: async () => new Map() },
      workProducts: { listForIssue: async () => [] },
      completedToday: async () => new Map(),
      reworkFeedback: async () => undefined,
      now: () => NOW,
    });
    const projectScope = new ProjectScopeGuard({
      lookupOwner: async (id) => (foreignProjects.has(id) ? "evil" : "o"),
      configuredOwner: () => "o",
      allowList: () => ["o/other", "acme/*"],
    });
    return new DashboardApi({
      config: {
        owner: "o",
        repo: "r",
        defaultProjectId,
        version: "9.9.9",
        features: { dashboard: true, sse: false },
      },
      repoAllowList: () => ["o/other", "acme/*"],
      projectScope: () => projectScope,
      snapshots: () => snapshots,
      auth: () => ({ authMode: "token", actor: "shared-token" }),
      actionPolicy: () => ({ readOnly, deny }),
      reclaimEnabled: () => true,
      opsPolicy: () => ({ get: async () => defaultOpsPolicyDocument(NOW) }),
      briefs: () => briefs,
      insights: () => insights,
      agents: () => queries,
      issues: () => ({
        getIssue: async (id: string) => {
          if (issueFailure) throw issueFailure;
          return issues.get(Number(id)) ?? null;
        },
        listIssueCommentsPage: async ({ issueNumber, limit, cursor }) => {
          const page = restPageFromCursor(cursor);
          const all = (comments.get(issueNumber) ?? []).map((c, i) => ({
            id: i,
            user: "bot",
            updatedAt: c.createdAt,
            ...c,
          }));
          const start = (page - 1) * limit;
          return listFromRestPage(all.slice(start, start + limit), {
            page,
            perPage: limit,
            hasNext: start + limit < all.length,
          });
        },
      }),
      projects: () => ({ listProjectsPage: async (options) => pageOfArray(projects, options) }),
      sprints: () => ({
        listSprintsPage: async ({ cursor, limit }) => {
          if (sprintFailure) throw sprintFailure;
          const page = restPageFromCursor(cursor);
          const start = (page - 1) * limit;
          return listFromRestPage(sprints.slice(start, start + limit), {
            page,
            perPage: limit,
            hasNext: start + limit < sprints.length,
            total: sprints.length,
          });
        },
        getCurrentSprint: async () => currentSprint,
      }),
      milestones: () => ({
        listMilestonesPage: async (options) => {
          milestoneStatusSeen = options.status;
          return pageOfArray(milestones, options);
        },
        getMilestoneMetrics: async (id: string) => {
          const m = milestones.find((x) => String(x.number) === id);
          if (!m) throw new ResourceNotFoundError(ResourceType.MILESTONE, id);
          return {
            id: m.id,
            title: m.title,
            openIssues: 3,
            closedIssues: 1,
            totalIssues: 4,
            completionPercentage: 25,
            status: m.status,
            isOverdue: false,
            isAtRisk: false,
          };
        },
      }),
      events: () => events,
      audit: () => ({
        get enabled() {
          return auditEnabled;
        },
        queryPage: (query) => auditLog.queryPage(query),
        trackMutation: (meta, fn, failureOf) => auditLog.trackMutation(meta, fn, failureOf),
      }),
      auditSummary: () => new AuditSummaryService(auditLog, () => NOW),
      setup: () =>
        new SetupReadinessService({
          doctor: { run: doctorRun as never },
          context: () => ({
            eventsEnabled: true,
            dashboardEnabled: true,
            dashboardUiBuilt: true,
            mcpHttpEnabled: false,
            inboundAuth: "token",
            allowUnauthenticated: false,
          }),
        }),
      doctor: () => ({ run: doctorRun as never }),
    });
  }

  const securityRecord = vi.fn();

  async function start(defaultProjectId = "PVT_1", dashboardWriteScope?: string): Promise<string> {
    const server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      events,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        dashboardApi: buildApi(defaultProjectId),
        ...(dashboardWriteScope ? { dashboardWriteScope } : {}),
      },
      logger,
      { record: securityRecord } as unknown as SecurityAuditLog,
      new StubAuthenticator()
    );
    await server.start();
    servers.push(server);
    return `http://127.0.0.1:${server.getStatus().port}/api/v1`;
  }

  const get = (base: string, path: string, headers: Record<string, string> = AUTH) =>
    fetch(`${base}${path}`, { headers });

  async function walk<T>(base: string, path: string): Promise<{ pages: number; items: T[] }> {
    const items: T[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const sep = path.includes("?") ? "&" : "?";
      const res = await get(
        base,
        `${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""}`
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: T[];
        pageInfo: { hasMore: boolean; nextCursor?: string };
      };
      items.push(...body.items);
      pages += 1;
      cursor = body.pageInfo.hasMore ? body.pageInfo.nextCursor : undefined;
      expect(pages).toBeLessThan(20);
    } while (cursor);
    return { pages, items };
  }

  describe("access", () => {
    it("rejects an unauthenticated read with the bearer challenge and never reaches the data", async () => {
      const base = await start();
      const res = await get(base, "/agents", {});
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect(agents.listAgents).not.toHaveBeenCalled();
    });

    it("answers 405 with Allow: GET to a write on a read-only endpoint, and 401 to an anonymous caller", async () => {
      const base = await start();
      const authed = await fetch(`${base}/meta`, { method: "POST", headers: JSON_AUTH });
      expect(authed.status).toBe(405);
      expect(authed.headers.get("allow")).toMatch(/GET/);
      const anonymous = await fetch(`${base}/meta`, { method: "POST" });
      expect(anonymous.status).toBe(401);
      const unknown = await fetch(`${base}/nope`, { method: "POST", headers: JSON_AUTH });
      expect(unknown.status).toBe(404);
    });

    it("never lets a response be cached and answers 404 for unknown routes", async () => {
      const base = await start();
      const ok = await get(base, "/meta");
      expect(ok.headers.get("cache-control")).toBe("no-store");
      for (const path of ["/nope", "/agents/a/b", "/briefs/unknown", "/meta/extra"]) {
        const res = await get(base, path);
        expect(res.status, path).toBe(404);
      }
    });
  });

  describe("meta", () => {
    it("tells the UI which repo, default project, roles and features this server has", async () => {
      const base = await start("PVT_default");
      const body = await (await get(base, "/meta")).json();
      expect(body).toMatchObject({
        owner: "o",
        repo: "r",
        projectId: "PVT_default",
        version: "9.9.9",
        features: { dashboard: true, sse: false },
      });
      expect(body.roles).toEqual(["exec", "pm", "em", "orchestrator", "worker", "reviewer"]);
    });

    it("tells the UI how callers authenticate and how a write is attributed", async () => {
      const base = await start();
      expect(await (await get(base, "/meta")).json()).toMatchObject({
        authMode: "token",
        actor: "shared-token",
      });
    });

    it("reports a null project when none is configured", async () => {
      const base = await start("");
      expect((await (await get(base, "/meta")).json()).projectId).toBeNull();
    });
  });

  describe("project fence", () => {
    const post = (base: string, path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    it("answers 403 PROJECT_NOT_ALLOWED to a read of a project a foreign owner holds, and 200 for an allowed one", async () => {
      foreignProjects.add("PVT_evil");
      const base = await start();
      for (const path of ["/insights", "/attention?role=pm", "/sprints", "/briefs/exec_summary"]) {
        const res = await get(base, `${path}${path.includes("?") ? "&" : "?"}projectId=PVT_evil`);
        expect(res.status, path).toBe(403);
        expect(await res.json(), path).toMatchObject({ code: "PROJECT_NOT_ALLOWED" });
      }
      expect((await get(base, "/insights?projectId=PVT_mine")).status).toBe(200);
    });

    it("answers 403 PROJECT_NOT_ALLOWED to an ack on a foreign project and writes nothing", async () => {
      foreignProjects.add("PVT_evil");
      const base = await start();
      const res = await post(base, "/attention/any-id/ack?projectId=PVT_evil", { role: "pm" });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "PROJECT_NOT_ALLOWED" });
      await auditLog.flush();
      expect((await auditLog.query({ tool: "insights" })).records).toEqual([]);
    });

    it("also fences the server default project", async () => {
      foreignProjects.add("PVT_1");
      const base = await start("PVT_1");
      const res = await get(base, "/insights");
      expect(res.status).toBe(403);
    });

    it("leaves projects of a foreign owner out of the project switcher list", async () => {
      projects = [1, 2, 3].map((n) => ({ id: `PVT_${n}`, title: `P${n}` }) as unknown as Project);
      foreignProjects.add("PVT_2");
      const base = await start();
      const { items } = await walk<{ id: string }>(base, "/projects?limit=10");
      expect(items.map((p) => p.id)).toEqual(["PVT_1", "PVT_3"]);
      const page = await (await get(base, "/projects?limit=10")).json();
      expect(page.truncated).toBe(true);
    });
  });

  describe("project resolution", () => {
    it("answers 400 naming PROJECT_ID for every project-scoped read when no project is given or configured", async () => {
      const base = await start("");
      for (const path of [
        "/attention?role=pm",
        "/insights",
        "/briefs/sprint_health",
        "/sprints",
        "/sprints/current",
      ]) {
        const res = await get(base, path);
        expect(res.status, path).toBe(400);
        expect((await res.json()).error, path).toContain("PROJECT_ID");
      }
    });

    it("serves the same reads when the project is passed explicitly", async () => {
      const base = await start("");
      const res = await get(base, "/insights?projectId=PVT_x");
      expect(res.status).toBe(200);
    });

    it("judges the explicit project over the server default on every project-scoped read", async () => {
      const base = await start();
      for (const path of [
        "/attention?role=exec",
        "/briefs/exec_summary",
        "/briefs/release_readiness",
        "/briefs/trends",
      ]) {
        const joiner = path.includes("?") ? "&" : "?";
        const own = await (await get(base, `${path}${joiner}projectId=PVT_other`)).json();
        expect(own.projectId, path).toBe("PVT_other");
        const dflt = await (await get(base, path)).json();
        expect(dflt.projectId, path).toBe("PVT_1");
      }
    });

    it("does not need a project for agents, milestones, events or audit", async () => {
      const base = await start("");
      for (const path of ["/agents", "/milestones", "/events", "/audit"]) {
        expect((await get(base, path)).status, path).toBe(200);
      }
    });
  });

  describe("attention and insights", () => {
    it("shows an orchestrator the platform and rejection-loop problems, strongest first", async () => {
      const base = await start();
      const res = await get(base, "/attention?role=orchestrator");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.projectId).toBe("PVT_1");
      expect(body.role).toBe("orchestrator");
      expect(body.items.map((i: { type: string }) => i.type).sort()).toEqual([
        "rate_limit_pressure",
        "rejection_loop",
      ]);
      const scores = body.items.map((i: { score: number }) => i.score);
      expect(scores).toEqual([...scores].sort((a: number, b: number) => b - a));
    });

    it("requires a valid role", async () => {
      const base = await start();
      const missing = await get(base, "/attention");
      expect(missing.status).toBe(400);
      expect((await missing.json()).error).toContain("orchestrator");
      expect((await get(base, "/attention?role=ceo")).status).toBe(400);
    });

    it("pages every insight exactly once by cursor", async () => {
      const base = await start();
      const { pages, items } = await walk<{ id: string }>(base, "/insights?limit=1");
      expect(pages).toBe(2);
      expect(new Set(items.map((i) => i.id)).size).toBe(2);
    });

    it("rejects a bad limit and a foreign cursor with 400", async () => {
      const base = await start();
      expect((await get(base, "/insights?limit=0")).status).toBe(400);
      expect((await get(base, "/insights?limit=101")).status).toBe(400);
      expect((await get(base, "/insights?limit=abc")).status).toBe(400);
      expect((await get(base, "/insights?cursor=garbage")).status).toBe(400);
    });
  });

  describe("briefs", () => {
    it("serves every brief with its envelope and the project it judged", async () => {
      const base = await start();
      const expected: Record<string, string> = {
        sprint_health: "health",
        milestone_health: "milestones",
        status_draft: "draft",
        sprint_plan_preview: "plan",
        swarm_attention: "swarm",
        fleet_budget: "fleet",
        exec_summary: "verdict",
        standup: "shipped",
        capacity: "demand",
        assignment_plan: "proposals",
        agent_scorecards: "agents",
        trends: "series",
        backlog_health: "counts",
        prd_funnel: "prds",
        critical_path: "path",
        bottlenecks: "stages",
        inflight_etas: "agents",
        policy_vs_actual: "rows",
        velocity_chart: "sprints",
        burndown_chart: "burndown",
        cycle_time_chart: "hours",
      };
      for (const [name, key] of Object.entries(expected)) {
        const res = await get(base, `/briefs/${name}`);
        expect(res.status, name).toBe(200);
        const body = await res.json();
        expect(body.projectId, name).toBe("PVT_1");
        expect(body, name).toHaveProperty(key);
        expect(body, name).toHaveProperty("generatedAt");
      }
    });

    it("answers a release readiness with no milestone named, never an error", async () => {
      const base = await start();
      const res = await get(base, "/briefs/release_readiness");
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveProperty("readiness");
    });

    it("still judges a named milestone by number", async () => {
      const base = await start();
      const ok = await get(base, "/briefs/release_readiness?milestone=1");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toHaveProperty("readiness");
    });

    it("rejects a non-positive capacity for the sprint plan preview", async () => {
      const base = await start();
      expect((await get(base, "/briefs/sprint_plan_preview?capacity=-3")).status).toBe(400);
      expect((await get(base, "/briefs/sprint_plan_preview?capacity=5")).status).toBe(200);
    });

    it("serves the chart briefs with their options and rejects out-of-range ones", async () => {
      const base = await start();
      const velocity = await (await get(base, "/briefs/velocity_chart?lastN=2")).json();
      expect(velocity.sprints.length).toBeLessThanOrEqual(2);
      const burndown = await (await get(base, "/briefs/burndown_chart")).json();
      expect(burndown.burndown.sprint.id).toBe("it1");
      expect(burndown.burndown.days).toHaveLength(14);
      const cycle = await (await get(base, "/briefs/cycle_time_chart?agentId=a1&days=7")).json();
      expect(cycle).toMatchObject({ agentId: "a1", windowDays: 7 });
      expect((await get(base, "/briefs/velocity_chart?lastN=0")).status).toBe(400);
      expect((await get(base, "/briefs/velocity_chart?lastN=99")).status).toBe(400);
      expect((await get(base, "/briefs/burndown_chart?sprintId=nope")).status).toBe(404);
    });
  });

  describe("agents", () => {
    it("pages the registry by cursor, hiding offline agents unless asked", async () => {
      for (const id of ["a1", "a2", "a3", "a4", "a5"]) agents.agents.set(id, agent(id));
      agents.agents.set("gone", agent("gone", { status: "offline" }));
      const base = await start();

      const visible = await walk<{ agent: { id: string } }>(base, "/agents?limit=2");
      expect(visible.pages).toBe(3);
      expect(visible.items.map((e) => e.agent.id).sort()).toEqual(["a1", "a2", "a3", "a4", "a5"]);

      const all = await walk<{ agent: { id: string } }>(
        base,
        "/agents?limit=4&includeOffline=true"
      );
      expect(all.items.map((e) => e.agent.id)).toContain("gone");
      expect(all.items).toHaveLength(6);
    });

    it("gives every agent one health verdict: a silent agent holding a claim is stale, never working", async () => {
      const silent = new Date(NOW.getTime() - 600 * 60_000).toISOString();
      agents.agents.set(
        "w1",
        agent("w1", {
          status: "working",
          currentTaskId: "42",
          currentTaskTitle: "t",
          registeredAt: silent,
          lastHeartbeat: silent,
        })
      );
      agents.agents.set("w2", agent("w2", { lastHeartbeat: NOW.toISOString() }));
      const base = await start();
      const { items } = await walk<{
        agent: { id: string };
        health: { state: string; holdsClaim: boolean; silentMinutes?: number };
      }>(base, "/agents");
      const byId = new Map(items.map((e) => [e.agent.id, e.health]));
      expect(byId.get("w1")).toMatchObject({
        state: "stale",
        holdsClaim: true,
        silentMinutes: 600,
      });
      expect(byId.get("w2")).toMatchObject({ state: "idle", holdsClaim: false });
    });

    it("gives one agent's own state with the live title of its task, and 404 for an unknown agent", async () => {
      agents.agents.set(
        "w1",
        agent("w1", { status: "working", currentTaskId: "42", currentTaskTitle: "stale title" })
      );
      const base = await start();
      const res = await get(base, "/agents/w1");
      expect(res.status).toBe(200);
      const state = await res.json();
      expect(state.agent).toMatchObject({ id: "w1", status: "working" });
      expect(state.task).toMatchObject({ issueNumber: 42, title: "Live title of #42" });
      expect(state.budget).toMatchObject({ usagePercent: 10 });

      const missing = await get(base, "/agents/ghost");
      expect(missing.status).toBe(404);
      expect((await missing.json()).error).toContain("ghost");
    });
  });

  describe("sprints and milestones", () => {
    it("pages sprints and reports the running one", async () => {
      sprints = [sprint("s1"), sprint("s2"), sprint("s3")];
      currentSprint = sprints[1] ?? null;
      const base = await start();
      const { pages, items } = await walk<Sprint>(base, "/sprints?limit=2");
      expect(pages).toBe(2);
      expect(items.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
      expect(await (await get(base, "/sprints/current")).json()).toMatchObject({
        sprint: { id: "s2" },
      });
    });

    it("says no sprint is running with a null, not an error", async () => {
      const base = await start();
      const res = await get(base, "/sprints/current");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sprint: null });
    });

    it("pages milestones and passes the status filter, refusing an unknown one", async () => {
      milestones = [milestone(1), milestone(2), milestone(3)];
      const base = await start();
      const { pages, items } = await walk<Milestone>(base, "/milestones?limit=2&status=open");
      expect(pages).toBe(2);
      expect(items.map((m) => m.number)).toEqual([1, 2, 3]);
      expect(milestoneStatusSeen).toBe("open");
      expect((await get(base, "/milestones?status=weird")).status).toBe(400);
    });

    it("maps a GitHub rate limit to 429 and an unexpected failure to a 500 that leaks nothing", async () => {
      const base = await start();
      sprintFailure = new RateLimitError("GitHub rate limit exceeded");
      const limited = await get(base, "/sprints");
      expect(limited.status).toBe(429);

      sprintFailure = new Error(`connection to 10.0.0.5 refused, token ${FAKE_PAT}`);
      const broken = await get(base, "/sprints");
      expect(broken.status).toBe(500);
      expect(await broken.json()).toEqual({ error: "Internal server error" });
    });
  });

  describe("events", () => {
    const stored = (n: number) => ({
      id: `evt-${n}`,
      type: "updated" as const,
      resourceType: "issue",
      resourceId: String(n),
      timestamp: new Date(NOW.getTime() + n * 1000).toISOString(),
      data: { n },
      source: "github" as const,
      kind: n % 2 === 0 ? "issues.closed" : "issues.opened",
    });

    it("pages CloudEvents newest first without gaps or repeats", async () => {
      for (let n = 1; n <= 5; n++) await events.storeEvent(stored(n) as never);
      const base = await start();
      const { pages, items } = await walk<DashboardCloudEvent>(base, "/events?limit=2");
      expect(pages).toBe(3);
      expect(items.map((e) => e.id)).toEqual(["evt-5", "evt-4", "evt-3", "evt-2", "evt-1"]);
      expect(items[0]).toMatchObject({
        specversion: "1.0",
        type: "io.github.mcp-project-manager.issues.opened",
      });
    });

    it("filters by kind and rejects a cursor the store did not issue", async () => {
      for (let n = 1; n <= 4; n++) await events.storeEvent(stored(n) as never);
      const base = await start();
      const { items } = await walk<DashboardCloudEvent>(base, "/events?kind=issues.closed");
      expect(items.map((e) => e.id)).toEqual(["evt-4", "evt-2"]);
      expect((await get(base, "/events?cursor=not-a-cursor")).status).toBe(400);
    });
  });

  describe("audit", () => {
    it("lists mutations without their arguments and redacts credential-shaped errors", async () => {
      auditLog.recordMutation({
        tool: "manage_issues",
        action: "create",
        target: "issue:o/r#1",
        outcome: "error",
        durationMs: 12,
        actor: "agent-1",
        args: { title: "x", token: FAKE_PAT },
        error: `boom ${FAKE_PAT}`,
        resultSummary: { secret: "do-not-show" },
      });
      const base = await start();
      const res = await get(base, "/audit?actor=agent-1");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(FAKE_PAT);
      expect(text).not.toContain("do-not-show");
      const body = JSON.parse(text);
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        actor: "agent-1",
        tool: "manage_issues",
        action: "create",
        outcome: "error",
      });
      expect(body.items[0]).not.toHaveProperty("args");
    });

    it("pages by cursor and filters by outcome", async () => {
      for (let n = 0; n < 5; n++) {
        auditLog.recordMutation({
          tool: "t",
          action: `a${n}`,
          target: `x:${n}`,
          outcome: n === 3 ? "error" : "success",
          durationMs: 1,
        });
      }
      const base = await start();
      const all = await walk<{ action: string }>(base, "/audit?limit=2");
      expect(all.pages).toBe(3);
      expect(all.items.map((r) => r.action).sort()).toEqual(["a0", "a1", "a2", "a3", "a4"]);
      const errors = await walk<{ action: string }>(base, "/audit?outcome=error");
      expect(errors.items.map((r) => r.action)).toEqual(["a3"]);
      expect((await get(base, "/audit?outcome=maybe")).status).toBe(400);
    });

    it("answers 503 naming AUDIT_LOG_ENABLED when auditing is off", async () => {
      auditEnabled = false;
      const base = await start();
      const res = await get(base, "/audit");
      expect(res.status).toBe(503);
      expect((await res.json()).error).toContain("AUDIT_LOG_ENABLED");
    });
  });

  describe("doctor", () => {
    it("returns the doctor report, checking the default project's fields", async () => {
      const base = await start("PVT_default");
      const res = await get(base, "/doctor");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok", findings: [] });
      expect(doctorRun).toHaveBeenCalledWith({ projectId: "PVT_default" });
    });

    it("runs without a project when none is known", async () => {
      const base = await start("");
      expect((await get(base, "/doctor")).status).toBe(200);
      expect(doctorRun).toHaveBeenCalledWith({ projectId: undefined });
    });
  });

  describe("attention filters", () => {
    it("forwards limit, minSeverity, types and cursor to the insight service", async () => {
      const base = await start();
      const all = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { type: string; severity: string }[];
      };
      expect(all.items.length).toBe(2);

      const one = await (await get(base, "/attention?role=orchestrator&limit=1")).json();
      expect(one.items).toHaveLength(1);
      expect(one.pageInfo.hasMore).toBe(true);
      const next = await (
        await get(
          base,
          `/attention?role=orchestrator&limit=1&cursor=${encodeURIComponent(one.pageInfo.nextCursor)}`
        )
      ).json();
      expect(next.items[0].id).not.toBe(one.items[0].id);

      const onlyLoop = await (
        await get(base, "/attention?role=orchestrator&types=rejection_loop")
      ).json();
      expect(onlyLoop.items.map((i: { type: string }) => i.type)).toEqual(["rejection_loop"]);

      const critical = await (
        await get(base, "/attention?role=orchestrator&minSeverity=critical")
      ).json();
      expect(critical.items).toEqual([]);
    });

    it("rejects an unknown severity, type or limit with 400", async () => {
      const base = await start();
      for (const q of ["minSeverity=urgent", "types=nope", "limit=0", "limit=1000"]) {
        const res = await get(base, `/attention?role=pm&${q}`);
        expect(res.status, q).toBe(400);
      }
    });
  });

  describe("detail reads", () => {
    const issue = (number: number): Issue =>
      ({
        id: `I_${number}`,
        number,
        title: `Issue ${number}`,
        description: "",
        status: "open",
        assignees: ["alice"],
        labels: ["bug"],
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        url: `https://github.com/o/r/issues/${number}`,
        blockedBy: [7],
      }) as Issue;

    it("shows a task with who holds it, its blockers and 404 for an unknown one", async () => {
      issues.set(42, issue(42));
      agents.agents.set("w1", agent("w1", { status: "working", currentTaskId: "42" }));
      const base = await start();
      const res = await get(base, "/tasks/42");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        task: { number: 42, title: "Issue 42", labels: ["bug"], blockedBy: [7], blocking: [] },
        claim: { agentId: "w1", status: "working" },
        workProducts: [],
      });

      issues.set(43, issue(43));
      const unclaimed = await (await get(base, "/tasks/43")).json();
      expect(unclaimed.claim).toBeNull();

      const missing = await get(base, "/tasks/999");
      expect(missing.status).toBe(404);
      expect((await missing.json()).error).toContain("#999");
      expect((await get(base, "/tasks/abc")).status).toBe(400);
      expect((await get(base, "/tasks/0")).status).toBe(400);
      expect((await get(base, "/tasks")).status).toBe(404);
    });

    it("answers a service failure by its cause: GitHub's not-found is 404, its rate limit 429", async () => {
      const base = await start();
      // What IssueService.getIssue throws for a number GitHub does not know: safeCall's wrapper.
      issueFailure = mapErrorToMCPError(
        new GitHubApiError(
          "Resource not found: Could not resolve to an Issue with the number of 99999999.",
          undefined,
          "NOT_FOUND",
          MCPErrorCode.RESOURCE_NOT_FOUND
        )
      );
      const missing = await get(base, "/tasks/99999999");
      expect(missing.status).toBe(404);
      expect((await missing.json()).error).toContain("99999999");

      issueFailure = mapErrorToMCPError(new RateLimitError("GitHub rate limit exceeded"));
      expect((await get(base, "/tasks/42")).status).toBe(429);
    });

    it("shows a milestone's counts with its forecast, and 404 for an unknown one", async () => {
      milestones = [milestone(1)];
      const base = await start();
      const res = await get(base, "/milestones/1");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.metrics).toMatchObject({ openIssues: 3, closedIssues: 1, totalIssues: 4 });
      expect(body).toHaveProperty("caveats");

      expect((await get(base, "/milestones/77")).status).toBe(404);
      expect((await get(base, "/milestones/abc")).status).toBe(400);
    });

    it("says the forecast is left out when no project is known, instead of failing", async () => {
      milestones = [milestone(1)];
      const base = await start("");
      const body = await (await get(base, "/milestones/1")).json();
      expect(body.health).toBeUndefined();
      expect(body.caveats.join(" ")).toContain("PROJECT_ID");
    });

    it("shows one insight by id and 404 for one that is not raised", async () => {
      const base = await start();
      const { items } = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string; type: string }[];
      };
      const first = items[0];
      expect(first).toBeDefined();
      const res = await get(base, `/insights/${encodeURIComponent((first as { id: string }).id)}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        projectId: "PVT_1",
        insight: { id: first?.id, type: first?.type },
      });
      const missing = await get(base, "/insights/ins-nope");
      expect(missing.status).toBe(404);
      expect((await missing.json()).error).toContain("ins-nope");
    });

    it("gives an agent's state with its review wait and scorecard row", async () => {
      agents.agents.set(
        "w1",
        agent("w1", {
          status: "needs_review",
          currentTaskId: "42",
          reviewSubmittedAt: new Date(NOW.getTime() - 60 * 60_000).toISOString(),
        })
      );
      snapshot = {
        ...snapshot,
        agents: [...snapshot.agents, snapshotAgent({ id: "w1" })],
        items: [
          ...snapshot.items,
          item({
            number: 500,
            state: "closed",
            claimedBy: "w1",
            closedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
          }),
        ],
      };
      const base = await start();
      const body = await (await get(base, "/agents/w1")).json();
      expect(body.agent).toMatchObject({ id: "w1", status: "needs_review" });
      expect(body.review).toMatchObject({ waitingMinutes: 60, overSla: false });
      expect(body.scorecard).toMatchObject({ agentId: "w1", closed: 1 });
    });

    it("leaves the scorecard out, saying why, when no project is known", async () => {
      agents.agents.set("w1", agent("w1"));
      const base = await start("");
      const body = await (await get(base, "/agents/w1")).json();
      expect(body.scorecard).toBeUndefined();
      expect(body.caveats.join(" ")).toContain("PROJECT_ID");
    });

    it("pages the repository's projects and filters by status", async () => {
      projects = [1, 2, 3].map((n) => ({ id: `PVT_${n}`, title: `P${n}` }) as unknown as Project);
      const base = await start();
      const { pages, items } = await walk<{ id: string }>(base, "/projects?limit=2");
      expect(pages).toBe(2);
      expect(items.map((p) => p.id)).toEqual(["PVT_1", "PVT_2", "PVT_3"]);
      expect((await get(base, "/projects?status=weird")).status).toBe(400);
    });

    it("reports the effective policy, read-only mode included", async () => {
      readOnly = true;
      deny = ["manage_issues.*"];
      const base = await start();
      const body = await (await get(base, "/policy")).json();
      expect(body.actions).toMatchObject({ readOnly: true, deny: ["manage_issues.*"] });
      expect(body.stale.reclaim.enabled).toBe(true);
      expect(body.team.insights.ackTtlHours).toBe(168);
      expect(body.audit.enabled).toBe(true);
      expect(body.team.workLoop).toHaveProperty("reviewerRoleRequired");
      expect(body.review).toEqual({ slaHours: 24 });
      expect(body.repos).toEqual({ configured: "o/r", allowList: ["o/other", "acme/*"] });
    });

    it("reports which capabilities work, from the doctor findings", async () => {
      const base = await start();
      const body = await (await get(base, "/setup")).json();
      const names = body.capabilities.map((c: { capability: string }) => c.capability);
      expect(names).toContain("worker_loop");
      expect(names).toContain("dashboard");
      expect(doctorRun).toHaveBeenCalledWith({ projectId: "PVT_1" });
    });

    it("summarizes the audit log by actor and tool, 400 for a bad time, 503 when off", async () => {
      auditLog.recordMutation({
        tool: "manage_issues",
        action: "create",
        target: "issue:o/r#1",
        outcome: "success",
        durationMs: 1,
        actor: "agent-1",
      });
      auditLog.recordMutation({
        tool: "manage_issues",
        action: "update",
        target: "issue:o/r#1",
        outcome: "error",
        durationMs: 1,
        actor: "agent-1",
        error: "PolicyDenied: read-only mode: manage_issues.update is a write action",
      });
      const base = await start();
      const res = await get(base, "/audit/summary");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(JSON.stringify(body.byActor)).toContain("agent-1");
      expect(JSON.stringify(body.byTool)).toContain("manage_issues");
      expect(JSON.stringify(body.refusals)).toContain("PolicyDenied");
      expect((await get(base, "/audit/summary?since=yesterday-ish")).status).toBe(400);
      expect((await get(base, "/audit/summary/extra")).status).toBe(404);

      auditEnabled = false;
      const off = await get(base, "/audit/summary");
      expect(off.status).toBe(503);
      expect((await off.json()).error).toContain("AUDIT_LOG_ENABLED");
    });

    it("rejects a bad days value for the scorecards and trends briefs", async () => {
      const base = await start();
      for (const name of ["agent_scorecards", "trends"]) {
        expect((await get(base, `/briefs/${name}?days=0`)).status, name).toBe(400);
        expect((await get(base, `/briefs/${name}?days=7`)).status, name).toBe(200);
      }
    });
  });

  describe("insight writes", () => {
    async function firstOrchestratorInsight(base: string): Promise<string> {
      const body = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string }[];
      };
      return (body.items[0] as { id: string }).id;
    }
    const post = (base: string, path: string, body: unknown, headers = JSON_AUTH) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const auditRows = async (filter: Record<string, string> = {}) => {
      await auditLog.flush();
      return (await auditLog.query({ tool: "insights", ...filter })).records;
    };

    it("acks an insight for a role, hiding it there, and audits the viewer", async () => {
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      const res = await post(base, `/attention/${encodeURIComponent(id)}/ack`, {
        role: "orchestrator",
        ttlHours: 2,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, data: { ack: { insightId: id, by: "dash" } } });

      const after = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string }[];
      };
      expect(after.items.map((i) => i.id)).not.toContain(id);

      const [row] = await auditRows({ action: "ack" });
      expect(row).toMatchObject({
        tool: "insights",
        action: "ack",
        target: `insight:${id}`,
        actor: "dash",
        outcome: "success",
      });
    });

    describe("write scope (OAuth)", () => {
      const bearer = (token: string) => ({ ...JSON_AUTH, Authorization: `Bearer ${token}` });
      const ackBody = { role: "orchestrator", ttlHours: 2 };

      it("refuses a token with read scopes only: 403 with the RFC 6750 challenge, nothing written", async () => {
        const base = await start();
        const id = await firstOrchestratorInsight(base);
        const res = await post(
          base,
          `/attention/${encodeURIComponent(id)}/ack`,
          ackBody,
          bearer("oauth-read")
        );
        expect(res.status).toBe(403);
        expect(res.headers.get("www-authenticate")).toContain(
          'error="insufficient_scope", scope="dashboard:write"'
        );
        expect(await res.json()).toMatchObject({
          code: "INSUFFICIENT_SCOPE",
          scope: "dashboard:write",
          error: expect.stringContaining("dashboard:write"),
        });
        expect(securityRecord).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "unauthorized_access",
            details: expect.objectContaining({ reason: "insufficient_scope" }),
          })
        );

        const after = (await (await get(base, "/attention?role=orchestrator")).json()) as {
          items: { id: string }[];
        };
        expect(after.items.map((i) => i.id)).toContain(id);
        expect(await auditRows({ action: "ack" })).toHaveLength(0);

        const snooze = await fetch(
          `${base}/attention/${encodeURIComponent(id)}/snooze?role=orchestrator`,
          { method: "DELETE", headers: bearer("oauth-read") }
        );
        expect(snooze.status).toBe(403);
      });

      it("accepts a token carrying the write scope and writes under its subject", async () => {
        const base = await start();
        const id = await firstOrchestratorInsight(base);
        const res = await post(
          base,
          `/attention/${encodeURIComponent(id)}/ack`,
          ackBody,
          bearer("oauth-write")
        );
        expect(res.status).toBe(200);
        const [row] = await auditRows({ action: "ack" });
        expect(row).toMatchObject({ actor: "alice", outcome: "success" });
      });

      it("honours a custom DASHBOARD_WRITE_SCOPE", async () => {
        const base = await start("PVT_1", "pm:write");
        const id = await firstOrchestratorInsight(base);
        const url = `/attention/${encodeURIComponent(id)}/ack`;
        const refused = await post(base, url, ackBody, bearer("oauth-write"));
        expect(refused.status).toBe(403);
        expect(refused.headers.get("www-authenticate")).toContain('scope="pm:write"');
        expect((await post(base, url, ackBody, bearer("oauth-custom"))).status).toBe(200);
      });

      it("leaves reads open to read scopes and the shared token writing", async () => {
        const base = await start();
        const id = await firstOrchestratorInsight(base);
        expect((await get(base, "/attention?role=orchestrator", bearer("oauth-read"))).status).toBe(
          200
        );
        const res = await post(base, `/attention/${encodeURIComponent(id)}/ack`, ackBody);
        expect(res.status).toBe(200);
      });
    });

    it("falls back to the shared-token actor when the credential carries no subject", async () => {
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      const res = await post(
        base,
        `/attention/${encodeURIComponent(id)}/ack`,
        { role: "orchestrator" },
        { Authorization: "Bearer nosub", "Content-Type": "application/json" }
      );
      expect(res.status).toBe(200);
      const [row] = await auditRows({ action: "ack" });
      expect(row?.actor).toBe("shared-token");
    });

    it("snoozes until a future time and undoes it, auditing both", async () => {
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      const until = new Date(NOW.getTime() + 24 * 3_600_000).toISOString();
      const snoozed = await post(base, `/attention/${encodeURIComponent(id)}/snooze`, {
        role: "orchestrator",
        until,
      });
      expect(snoozed.status).toBe(200);
      expect(await snoozed.json()).toMatchObject({ data: { snooze: { insightId: id, until } } });
      let visible = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string }[];
      };
      expect(visible.items.map((i) => i.id)).not.toContain(id);

      const undone = await fetch(
        `${base}/attention/${encodeURIComponent(id)}/snooze?role=orchestrator`,
        { method: "DELETE", headers: AUTH }
      );
      expect(undone.status).toBe(200);
      expect(await undone.json()).toMatchObject({ data: { removed: true } });
      visible = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string }[];
      };
      expect(visible.items.map((i) => i.id)).toContain(id);

      const actions = (await auditRows()).map((r) => `${r.action}:${r.actor}:${r.outcome}`).sort();
      expect(actions).toEqual(["snooze:dash:success", "unsnooze:dash:success"]);
    });

    it("refuses every write in read-only mode with 403 PolicyDenied, changing nothing and auditing the attempt", async () => {
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      readOnly = true;
      const ack = await post(base, `/attention/${encodeURIComponent(id)}/ack`, {
        role: "orchestrator",
      });
      expect(ack.status).toBe(403);
      expect(await ack.json()).toMatchObject({ code: "PolicyDenied" });
      const snooze = await post(base, `/attention/${encodeURIComponent(id)}/snooze`, {
        role: "orchestrator",
        until: new Date(NOW.getTime() + 3_600_000).toISOString(),
      });
      expect(snooze.status).toBe(403);
      const unsnooze = await fetch(
        `${base}/attention/${encodeURIComponent(id)}/snooze?role=orchestrator`,
        { method: "DELETE", headers: AUTH }
      );
      expect(unsnooze.status).toBe(403);

      readOnly = false;
      const still = (await (await get(base, "/attention?role=orchestrator")).json()) as {
        items: { id: string }[];
      };
      expect(still.items.map((i) => i.id)).toContain(id);
      const rows = await auditRows();
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.outcome === "error" && r.actor === "dash")).toBe(true);
      expect(rows[0]?.error).toContain("PolicyDenied");
    });

    it("honours a deny-list entry for one action only", async () => {
      deny = ["insights.snooze"];
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      const snooze = await post(base, `/attention/${encodeURIComponent(id)}/snooze`, {
        role: "orchestrator",
        until: new Date(NOW.getTime() + 3_600_000).toISOString(),
      });
      expect(snooze.status).toBe(403);
      const ack = await post(base, `/attention/${encodeURIComponent(id)}/ack`, {
        role: "orchestrator",
      });
      expect(ack.status).toBe(200);
    });

    it("answers 400 for a malformed request, with nothing written or audited", async () => {
      const base = await start();
      const id = encodeURIComponent(await firstOrchestratorInsight(base));
      const cases: [string, unknown, number][] = [
        [`/attention/${id}/ack`, {}, 400],
        [`/attention/${id}/ack`, { role: "ceo" }, 400],
        [`/attention/${id}/ack`, { role: "pm", ttlHours: -1 }, 400],
        [`/attention/${id}/ack`, { role: "pm", extra: true }, 400],
        [`/attention/${id}/ack`, "not json", 400],
        [`/attention/${id}/ack`, "", 400],
        [`/attention/${id}/snooze`, { role: "pm" }, 400],
        [`/attention/${id}/snooze`, { role: "pm", until: "someday" }, 400],
      ];
      for (const [path, body, status] of cases) {
        const res = await post(base, path, body);
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(status);
        expect(typeof (await res.json()).error).toBe("string");
      }
      const wrongType = await post(
        base,
        `/attention/${id}/ack`,
        { role: "pm" },
        {
          ...AUTH,
          "Content-Type": "text/plain",
        }
      );
      expect(wrongType.status).toBe(415);
      const noRole = await fetch(`${base}/attention/${id}/snooze`, {
        method: "DELETE",
        headers: AUTH,
      });
      expect(noRole.status).toBe(400);
      expect(await auditRows()).toHaveLength(0);
    });

    it("answers typed refusals: 404 for an insight not raised, 400 for a role it is not for or a past time", async () => {
      const base = await start();
      const id = await firstOrchestratorInsight(base);
      const missing = await post(base, "/attention/ins-nope/ack", { role: "pm" });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: "INSIGHT_NOT_FOUND" });

      const wrongRole = await post(base, `/attention/${encodeURIComponent(id)}/ack`, {
        role: "worker",
      });
      expect(wrongRole.status).toBe(400);
      expect(await wrongRole.json()).toMatchObject({ code: "INSIGHT_NOT_FOR_ROLE" });

      const past = await post(base, `/attention/${encodeURIComponent(id)}/snooze`, {
        role: "orchestrator",
        until: new Date(NOW.getTime() - 3_600_000).toISOString(),
      });
      expect(past.status).toBe(400);
      expect(await past.json()).toMatchObject({ code: "INVALID_SNOOZE_UNTIL" });

      const rows = await auditRows();
      expect(rows.every((r) => r.outcome === "error")).toBe(true);
    });

    it("needs the same credential as a read, and a project", async () => {
      const base = await start("");
      const anonymous = await fetch(`${base}/attention/x/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "pm" }),
      });
      expect(anonymous.status).toBe(401);
      const noProject = await post(base, "/attention/x/ack", { role: "pm" });
      expect(noProject.status).toBe(400);
      expect((await noProject.json()).error).toContain("PROJECT_ID");
    });

    it("answers 405 naming the right methods to a wrong method on a write path", async () => {
      const base = await start();
      const ack = await fetch(`${base}/attention/x/ack`, { method: "DELETE", headers: AUTH });
      expect(ack.status).toBe(405);
      expect(ack.headers.get("allow")).toBe("POST");
      const put = await fetch(`${base}/attention/x/snooze`, { method: "PUT", headers: AUTH });
      expect(put.status).toBe(405);
      expect(put.headers.get("allow")).toMatch(/POST.*DELETE/);
    });
  });

  describe("task, agent and milestone depth", () => {
    const task = (number: number): Issue =>
      ({
        id: `I_${number}`,
        number,
        title: `Issue ${number}`,
        description: "",
        status: "open",
        assignees: [],
        labels: [],
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        url: `https://github.com/o/r/issues/${number}`,
      }) as Issue;
    const rejection = (reviewer: string, id: string, feedback: string, at: string) => ({
      body: `## Agent Work Rejected\n\n**Reviewer:** ${reviewer} (\`${id}\`)\n**Feedback:** ${feedback}\n**Rejected at:** ${at}`,
      createdAt: "2026-03-01T00:00:00.000Z",
    });

    it("tells how long a task has been in its status, when the project is known", async () => {
      const entered = new Date(NOW.getTime() - 5 * 3_600_000).toISOString();
      issues.set(470, task(470));
      snapshot = {
        ...snapshot,
        items: snapshot.items.map((i) =>
          i.number === 470 ? { ...i, statusEnteredAt: entered } : i
        ),
      };
      const base = await start();
      expect((await (await get(base, "/tasks/470")).json()).statusEnteredAt).toBe(entered);

      const noProject = await start("");
      const body = await (await get(noProject, "/tasks/470")).json();
      expect(body.statusEnteredAt).toBeUndefined();
      expect(body.caveats.join(" ")).toContain("PROJECT_ID");
    });

    it("lists review verdicts newest first with reviewer and feedback, and says approvals are not recorded", async () => {
      issues.set(42, task(42));
      comments.set(42, [
        { body: "just a comment", createdAt: "2026-03-01T00:00:00.000Z" },
        rejection("Rita", "rev-1", "Add a test.\nAnd docs.", "2026-03-02T10:00:00.000Z"),
        rejection("Sam", "rev-2", "Still failing CI", "2026-03-03T10:00:00.000Z"),
      ]);
      const base = await start();
      const body = await (await get(base, "/tasks/42")).json();
      expect(body.reviews).toEqual([
        {
          verdict: "rejected",
          reviewer: "Sam",
          reviewerId: "rev-2",
          feedback: "Still failing CI",
          at: "2026-03-03T10:00:00.000Z",
        },
        {
          verdict: "rejected",
          reviewer: "Rita",
          reviewerId: "rev-1",
          feedback: "Add a test.\nAnd docs.",
          at: "2026-03-02T10:00:00.000Z",
        },
      ]);
      expect(body.caveats.join(" ")).toContain("approval");
    });

    it("finds rejections beyond the first page of comments", async () => {
      issues.set(42, task(42));
      const filler = Array.from({ length: 100 }, () => ({
        body: "chatter",
        createdAt: "2026-03-01T00:00:00.000Z",
      }));
      comments.set(42, [
        ...filler,
        rejection("Rita", "rev-1", "late verdict", "2026-03-02T10:00:00.000Z"),
      ]);
      const base = await start();
      const body = await (await get(base, "/tasks/42")).json();
      expect(body.reviews.map((r: { feedback: string }) => r.feedback)).toEqual(["late verdict"]);
    });

    describe("agent activity", () => {
      const at = (n: number) => new Date(NOW.getTime() + n * 1000).toISOString();
      const event = (n: number, kind: string, data: unknown, extra: Record<string, unknown> = {}) =>
        ({
          id: `${kind}-${n}`,
          type: "updated" as const,
          resourceType: "project",
          resourceId: "w1",
          timestamp: at(n),
          data,
          source: "system" as const,
          kind,
          ...extra,
        }) as never;

      it("shows only what concerns the agent, newest first, following the cursor", async () => {
        await events.storeEvent(event(1, "agent.heartbeat", { agentId: "w1", progress: 10 }));
        await events.storeEvent(
          event(2, "agent.heartbeat", { agentId: "w2" }, { resourceId: "w2" })
        );
        await events.storeEvent(
          event(
            3,
            "mutation.completed",
            { tool: "manage_issues", action: "update" },
            { resourceId: "42", subject: "o/r#42", metadata: { actor: "w1" } }
          )
        );
        await events.storeEvent(
          event(
            4,
            "mutation.completed",
            { tool: "manage_issues", action: "create" },
            { resourceId: "43", metadata: { actor: "w2" } }
          )
        );
        await events.storeEvent(event(5, "agent.deregistered", { agentId: "w1" }));
        const base = await start();

        const all = await walk<{ id: string; kind: string }>(base, "/agents/w1/activity?limit=2");
        expect(all.items.map((e) => e.id)).toEqual([
          "agent.deregistered-5",
          "mutation.completed-3",
          "agent.heartbeat-1",
        ]);
        const first = await (await get(base, "/agents/w1/activity?limit=2")).json();
        expect(first.items[1]).toMatchObject({
          tool: "manage_issues",
          action: "update",
          target: "o/r#42",
        });
        expect(first.items.at(-1)).toBeDefined();
        const withProgress = all.items.find((e) => e.id === "agent.heartbeat-1");
        expect(withProgress).toMatchObject({ progress: 10 });
      });

      it("is empty, not an error, for an agent with no events, and rejects a bad limit", async () => {
        const base = await start();
        const res = await get(base, "/agents/nobody/activity");
        expect(res.status).toBe(200);
        expect((await res.json()).items).toEqual([]);
        expect((await get(base, "/agents/w1/activity?limit=0")).status).toBe(400);
        expect((await get(base, "/agents/w1/other")).status).toBe(404);
      });
    });

    describe("milestone items", () => {
      it("groups the milestone's open items, folds blocked chains by root and counts exactly", async () => {
        milestones = [milestone(1)];
        snapshot = {
          ...snapshot,
          items: [
            ...snapshot.items,
            item({
              number: 480,
              status: "Todo",
              milestoneNumber: 1,
              blockedBy: [{ number: 50, state: "open" }] as never,
            }),
          ],
        };
        const base = await start();
        const body = await (await get(base, "/milestones/1")).json();
        const items = body.items;
        expect(items.milestone).toMatchObject({ number: 1, title: "v1" });
        expect(items.counts).toEqual({ open: 2, closed: 12, total: 14 });
        expect(items.groups.blocked.map((i: { number: number }) => i.number)).toEqual([480]);
        expect(items.groups.inProgress.map((i: { number: number }) => i.number)).toEqual([50]);
        expect(items.blockedByCause).toMatchObject([
          { cause: "dependency", root: "#50", blocked: [{ number: 480 }] },
        ]);
        expect(items.closed).toHaveLength(12);
        expect(items.truncated).toBe(false);
        expect(items.scopeChange).toBeUndefined();
        expect(items.caveats.join(" ")).toContain("scope change");
      });

      it("says how much scope was added since the earliest recorded day", async () => {
        milestones = [milestone(1)];
        historyDays = [
          {
            projectId: "PVT_1",
            day: "2026-03-01",
            generatedAt: "2026-03-01T12:00:00.000Z",
            truncated: false,
            counts: { open: 5, closed: 9, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
            closedToday: 0,
            mergedPrsToday: 0,
            milestones: [{ number: 1, title: "v1", open: 3, closed: 9, verdict: "on_track" }],
            sprint: undefined,
            budgets: [],
            insights: [],
          },
        ];
        const base = await start();
        const { items } = await (await get(base, "/milestones/1")).json();
        expect(items.scopeChange).toEqual({ sinceDay: "2026-03-01", was: 12, now: 14, added: 2 });
      });

      it("caps long lists but keeps the counts exact and flags truncation", async () => {
        milestones = [milestone(1)];
        const many = Array.from({ length: 30 }, (_, i) =>
          item({ number: 600 + i, status: "Todo", assignees: ["alice"], milestoneNumber: 1 })
        );
        snapshot = { ...snapshot, items: [...snapshot.items, ...many] };
        const base = await start();
        const { items } = await (await get(base, "/milestones/1")).json();
        expect(items.counts.open).toBe(31);
        const listed = Object.values(items.groups as Record<string, unknown[]>).reduce(
          (n, g) => n + g.length,
          0
        );
        expect(listed).toBeLessThan(31);
        expect(items.truncated).toBe(true);
      });
    });
  });

  describe("review queue", () => {
    const HOUR = 3_600_000;
    function queueSnapshot(): ProjectSnapshot {
      return {
        ...snapshot,
        items: [
          ...snapshot.items,
          item({
            number: 700,
            status: "In Review",
            claimedBy: "w1",
            reviewRequestedAt: ago(30 * HOUR),
            rejectionCount: 2,
          }),
          item({
            number: 701,
            status: "In Review",
            assignees: ["alice"],
            reviewRequestedAt: ago(2 * HOUR),
          }),
          item({ number: 702, status: "In Review", reviewRequestedAt: ago(5 * HOUR) }),
        ],
        pullRequests: [
          snapshotPr({
            number: 90,
            linkedIssueNumbers: [700],
            ciState: "failure",
            reviewDecision: "changes_requested",
          }),
          snapshotPr({
            number: 91,
            linkedIssueNumbers: [701],
            ciState: "success",
            reviewDecision: "approved",
          }),
        ],
      };
    }

    it("orders by wait, flags SLA breaches and carries rework and merge blockers per task", async () => {
      snapshot = queueSnapshot();
      const base = await start();
      const res = await get(base, "/review-queue");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ slaHours: 24, slaMinutes: 1440, total: 3, overSla: 1 });
      expect(body.items.map((i: { task: { number: number } }) => i.task.number)).toEqual([
        700, 702, 701,
      ]);
      const [late, noPr, ready] = body.items;
      expect(late).toMatchObject({
        submitter: "w1",
        waitMinutes: 1800,
        overSla: true,
        reworkCount: 2,
        pr: { number: 90, mergeable: false },
      });
      expect(late.pr.blockers.map((b: { code: string }) => b.code)).toEqual([
        "changes_requested",
        "ci_failing",
      ]);
      expect(noPr.pr).toBeUndefined();
      expect(noPr.overSla).toBe(false);
      expect(ready).toMatchObject({
        submitter: "alice",
        pr: { number: 91, mergeable: true, blockers: [] },
      });
    });

    it("bounds the list but keeps the totals, and rejects a bad limit", async () => {
      snapshot = queueSnapshot();
      const base = await start();
      const body = await (await get(base, "/review-queue?limit=1")).json();
      expect(body.items).toHaveLength(1);
      expect(body.total).toBe(3);
      expect(body.caveats.join(" ")).toContain("longest waits of 3");
      expect((await get(base, "/review-queue?limit=0")).status).toBe(400);
      expect((await get(base, "/review-queue/x")).status).toBe(404);
    });

    it("is an empty queue, not an error, when nothing awaits review", async () => {
      const base = await start();
      expect(await (await get(base, "/review-queue")).json()).toMatchObject({
        total: 0,
        overSla: 0,
        items: [],
      });
    });
  });
});
