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
import { RateLimitError } from "../../../../../domain/errors";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../../domain/insights/state";
import type { InsightStateDocument } from "../../../../../domain/insights/types";
import { ResourceStatus } from "../../../../../domain/resource-types";
import type { Milestone, Sprint } from "../../../../../domain/types";
import {
  DashboardApi,
  nearestDueMilestone,
} from "../../../../../infrastructure/dashboard/DashboardApi";
import { EventStore } from "../../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../../infrastructure/events/GitHubWebhookHandler";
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
import { InMemoryAgentStore } from "../../../../helpers/InMemoryAgentStore";
import { healthySnapshot, item, NOW } from "../../../services/insights/snapshotFixture";

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
/** A GitHub-PAT-shaped string; the audit view must never show it. */
const FAKE_PAT = `ghp_${"a1B2".repeat(9)}`;
const AUTH = { Authorization: "Bearer good" };

class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "dash" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

class MemoryInsightState {
  doc: InsightStateDocument = emptyInsightState(NOW);
  async read() {
    return structuredClone(this.doc);
  }
  async update(mutator: (fresh: InsightStateDocument) => InsightStateDocument) {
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

function milestone(number: number, status = ResourceStatus.ACTIVE): Milestone {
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
  let milestoneStatusSeen: string | undefined;
  let doctorRun: Mock;
  let auditEnabled: boolean;
  let auditLog: MutationAuditLog;
  let snapshot: ProjectSnapshot;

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
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
    await auditLog.close();
    await rm(tmp, { recursive: true, force: true });
  });

  function buildApi(defaultProjectId: string): DashboardApi {
    const snapshots = { take: async () => snapshot };
    const insights = new InsightService({
      snapshots,
      state: new MemoryInsightState(),
      now: () => NOW,
    });
    const briefs = new BriefService({ snapshots, now: () => NOW });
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
    return new DashboardApi({
      config: {
        owner: "o",
        repo: "r",
        defaultProjectId,
        version: "9.9.9",
        features: { dashboard: true, sse: false },
      },
      briefs: () => briefs,
      insights: () => insights,
      agents: () => queries,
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
      }),
      events: () => events,
      audit: () => ({
        get enabled() {
          return auditEnabled;
        },
        queryPage: (query) => auditLog.queryPage(query),
      }),
      doctor: () => ({ run: doctorRun as never }),
    });
  }

  async function start(defaultProjectId = "PVT_1"): Promise<string> {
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
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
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

    it("is read-only: a POST is 405 for an authenticated caller and 401 for an anonymous one", async () => {
      const base = await start();
      const authed = await fetch(`${base}/meta`, { method: "POST", headers: AUTH });
      expect(authed.status).toBe(405);
      expect(authed.headers.get("allow")).toMatch(/GET/);
      const anonymous = await fetch(`${base}/meta`, { method: "POST" });
      expect(anonymous.status).toBe(401);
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

    it("reports a null project when none is configured", async () => {
      const base = await start("");
      expect((await (await get(base, "/meta")).json()).projectId).toBeNull();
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

    it("judges the nearest-due open milestone when none is named, and says which one", async () => {
      milestones = [
        { ...milestone(9), dueDate: "2099-06-01T00:00:00Z" },
        { ...milestone(1), dueDate: "2099-01-01T00:00:00Z" },
        { ...milestone(5), dueDate: "2001-01-01T00:00:00Z" },
      ];
      const base = await start();
      const res = await get(base, "/briefs/release_readiness");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.readiness.milestone).toBe("v1");
      expect(body.caveats.join(" ")).toContain("#1");
      expect(milestoneStatusSeen).toBe("open");
    });

    it("answers an empty readiness, not an error, when no milestone is open", async () => {
      snapshot = { ...snapshot, milestones: [] };
      const base = await start();
      const res = await get(base, "/briefs/release_readiness");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.readiness).toMatchObject({ ready: true, blocking: [] });
      expect(body.readiness.milestone).toBeUndefined();
      expect(body.caveats.join(" ")).toContain("No open milestone");
    });

    it("picks the next release by due date, then the most overdue, then the most open issues", () => {
      const m = (n: number, over: Partial<Milestone> = {}) => ({ ...milestone(n), ...over });
      const now = Date.parse("2026-12-07T00:00:00Z");
      expect(
        nearestDueMilestone(
          [
            m(1, { dueDate: "2027-03-01T00:00:00Z" }),
            m(2, { dueDate: "2026-12-20T00:00:00Z" }),
            m(3, { dueDate: "2026-01-01T00:00:00Z" }),
          ],
          now
        )?.number
      ).toBe(2);
      expect(
        nearestDueMilestone(
          [
            m(1, { dueDate: "2026-11-01T00:00:00Z" }),
            m(3, { dueDate: "2026-01-01T00:00:00Z" }),
            m(4),
          ],
          now
        )?.number
      ).toBe(3);
      expect(
        nearestDueMilestone(
          [
            m(1, { progress: { percent: 90, complete: 9, total: 10 } }),
            m(2, { progress: { percent: 10, complete: 1, total: 10 } }),
          ],
          now
        )?.number
      ).toBe(2);
      expect(nearestDueMilestone([], now)).toBeUndefined();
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
});
