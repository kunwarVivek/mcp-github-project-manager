import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, Role, type SendMessageRequest, type Task, TaskState } from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import { isRecord, type Json, type SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { SseReader } from "../runtime/sse";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import {
  act,
  addToProject,
  arr,
  createIssue,
  dataOf,
  entity,
  listPage,
  parseNextActions,
  rec,
  str,
  teardown,
} from "./support";
import { brief, expectSendable, freshSnapshot, type PresetRole } from "./support-briefs";
import { startHttpSibling } from "./surfaces";

const JOURNEY = "surfaces-parity";

/** The default of `HTTP_RATE_LIMIT`: requests per window per client address. */
const DEFAULT_RATE_LIMIT = 100;

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  /** The parsed JSON body; undefined when the body is not JSON. */
  json: unknown;
}

async function request(
  url: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
): Promise<Reply> {
  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      ...options.headers,
      ...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }).catch((error: unknown) => {
    // undici hides the reason (ECONNRESET, closed socket, refused) in `cause`.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
    throw new Error(
      `${options.method ?? "GET"} ${url}: fetch failed${cause ? ` (${cause.name}: ${cause.message})` : ""}`
    );
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function a2aMessage(text: string): SendMessageRequest {
  const message: Message = {
    messageId: randomUUID(),
    contextId: "",
    taskId: "",
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: "text", value: text },
        metadata: undefined,
        filename: "",
        mediaType: "text/plain",
      },
    ],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
  return { tenant: "", message, configuration: undefined, metadata: undefined };
}

/** The brief endpoints of wave 3 plus release readiness: the key each answer must carry, and the role it is for. */
const BRIEFS: Record<string, { key: string; role: PresetRole }> = {
  exec_summary: { key: "verdict", role: "exec" },
  standup: { key: "since", role: "pm" },
  capacity: { key: "demand", role: "orchestrator" },
  assignment_plan: { key: "proposals", role: "orchestrator" },
  agent_scorecards: { key: "agents", role: "orchestrator" },
  trends: { key: "series", role: "pm" },
  backlog_health: { key: "counts", role: "pm" },
  prd_funnel: { key: "prds", role: "pm" },
  critical_path: { key: "path", role: "orchestrator" },
  bottlenecks: { key: "stages", role: "orchestrator" },
  release_readiness: { key: "readiness", role: "pm" },
  status_draft: { key: "draft", role: "pm" },
  sprint_plan_preview: { key: "plan", role: "pm" },
  inflight_etas: { key: "agents", role: "orchestrator" },
  policy_vs_actual: { key: "rows", role: "orchestrator" },
  velocity_chart: { key: "sprints", role: "pm" },
  cycle_time_chart: { key: "hours", role: "pm" },
  // burndown_chart answers without `burndown` when no sprint runs: it has its own step.
};

/** The insight threshold each policy-vs-actual row's limit is read from (`stale_agent` has its own policy). */
const ROW_THRESHOLD: Record<string, string> = {
  wip_limit: "wipLimit",
  review_sla: "reviewQueueHours",
  stalled_item: "stalledItemDays",
  claim_without_progress: "claimWithoutProgressMinutes",
  rejection_loop: "rejectionLoopCount",
  pr_stale: "prStaleDays",
};

/** The ids and addressed roles of the insights `GET /attention?role=` lists. */
async function attentionOf(
  api: (path: string) => Promise<Reply>,
  role: string,
  projectId: string
): Promise<Array<{ id: string; roles: string[] }>> {
  const digest = rec(
    (await api(`/attention?role=${role}&limit=50&projectId=${encodeURIComponent(projectId)}`)).json,
    "attention"
  );
  return arr(digest.items, "attention.items").map((item, i) => {
    const insight = rec(item, `attention.items[${i}]`);
    return {
      id: str(insight.id, "insight id"),
      roles: arr(insight.roles, "insight roles").map(String),
    };
  });
}

/** The ids, in order, of an insight digest's items. */
function idsOf(digest: Json, what: string): string[] {
  return arr(digest.items, `${what}.items`).map((item, i) =>
    str(rec(item, `${what}.items[${i}]`).id, `${what}.items[${i}].id`)
  );
}

/**
 * Role: platform operator and dashboard user. The HTTP read surfaces (dashboard `/api/v1`, the
 * `/ui` SPA, A2A, AG-UI) must be authenticated, uncacheable, read-only where they claim to be, and
 * above all tell the SAME truth as the MCP tools: one project, one moment, one answer. A sibling
 * server runs the built product with every surface on; a second one keeps the default rate limit.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["labels-milestones", "project", "work-breakdown", "agents"],
  // Acknowledges and snoozes insights of the seed project: other lanes' digests must not move meanwhile.
  serial: true,
  tiers: ["full"],
  estimatePoints: 320,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const mvp = need(ctx.shared, "milestones.mvp");
    const token = randomBytes(16).toString("hex");
    const dirs: string[] = [];
    const closers: Array<() => Promise<void>> = [];
    const poolIssues: number[] = [];
    let server: SeedClient | undefined;

    const scratchDir = (prefix: string): string => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    };

    try {
      const base = await j.step(
        "setup: the built server with dashboard, AG-UI, A2A and /mcp on a free port",
        async () => {
          const started = await startHttpSibling(ctx, {
            DASHBOARD_ENABLED: "true",
            AGUI_ENABLED: "true",
            AGUI_DEBOUNCE_MS: "200",
            A2A_ENABLED: "true",
            A2A_PROJECT_ID: projectId,
            MCP_HTTP_ENABLED: "true",
            EVENTS_AUTH_TOKEN: token,
            PROJECT_ID: projectId,
            CACHE_DIRECTORY: scratchDir("seed-parity-"),
            AUDIT_LOG_PATH: join(scratchDir("seed-parity-audit-"), "mutations.jsonl"),
            // Many requests in a burst; the limiter is exercised on its own server below.
            HTTP_RATE_LIMIT: "100000",
          });
          server = started.client;
          closers.push(() => started.client.close());
          return started.url;
        }
      );
      if (base === undefined || server === undefined) return;
      const sctx: SeedContext = { ...ctx, client: server };
      const api = (path: string, authed = true) =>
        request(`${base}/api/v1${path}`, { token: authed ? token : undefined });

      // ---- /api/v1: auth, caching, shapes ----------------------------------------------
      await j.step("/api/v1 needs the token; every answer is Cache-Control: no-store", async () => {
        j.equal((await api("/meta", false)).status, 401, "no token is 401");
        j.equal(
          (await request(`${base}/api/v1/meta`, { token: "wrong" })).status,
          401,
          "a wrong token is 401"
        );
        const meta = await api("/meta");
        j.equal(meta.status, 200, "the token is accepted");
        j.equal(meta.headers.get("cache-control"), "no-store", "meta is no-store");
        const body = rec(meta.json, "meta");
        j.equal(body.owner, ctx.owner, "meta names the owner");
        j.equal(body.repo, ctx.repo, "meta names the repository");
        j.equal(body.projectId, projectId, "meta names the default project");
        const features = rec(body.features, "meta.features");
        for (const flag of ["dashboard", "agui", "a2a", "mcpHttp"]) {
          j.equal(features[flag], true, `meta says the ${flag} surface is on`);
        }
        j.expect(
          arr(body.roles, "meta.roles").includes("em"),
          "meta lists the roles a dashboard can ask for"
        );
        const missing = await api("/nope");
        j.equal(missing.status, 404, "an unknown path is 404");
        j.equal(missing.headers.get("cache-control"), "no-store", "a 404 is no-store too");
        const attention = await api("/attention?role=em");
        j.equal(attention.status, 200, "attention answers");
        j.equal(attention.headers.get("cache-control"), "no-store", "attention is no-store");
      });

      await j.step(
        "/api/v1 writes only where it says: a read route answers 405 to every other method with the Allow it really has",
        async () => {
          for (const method of ["POST", "DELETE"]) {
            const res = await request(`${base}/api/v1/meta`, {
              method,
              token,
              body: method === "POST" ? {} : undefined,
            });
            j.equal(res.status, 405, `${method} on /meta is 405`);
            j.equal(
              res.headers.get("allow"),
              "GET, HEAD",
              `/meta is read-only: Allow is GET, HEAD, got "${res.headers.get("allow")}"`
            );
          }
          for (const method of ["PUT", "PATCH"]) {
            const res = await request(`${base}/api/v1/meta`, { method, token });
            j.equal(res.status, 405, `${method} on /meta is 405`);
            j.expect(
              /GET/.test(res.headers.get("allow") ?? ""),
              `the 405 lists GET in Allow, got "${res.headers.get("allow")}"`
            );
          }
          j.equal(
            (await request(`${base}/api/v1/meta`, { method: "POST", body: {} })).status,
            401,
            "an unauthenticated POST is refused before the method is judged"
          );
          for (const method of ["DELETE", "PUT", "PATCH"]) {
            j.equal(
              (await request(`${base}/api/v1/insights`, { method, token })).status,
              405,
              `${method} on /insights is 405`
            );
          }
          // The write routes: ack is POST only; snooze is POST and DELETE.
          const ackDelete = await request(`${base}/api/v1/attention/x/ack`, {
            method: "DELETE",
            token,
          });
          j.equal(ackDelete.status, 405, "DELETE on .../ack is 405");
          j.equal(ackDelete.headers.get("allow"), "POST", "ack allows POST only");
          const snoozePut = await request(`${base}/api/v1/attention/x/snooze`, {
            method: "PUT",
            token,
          });
          j.equal(snoozePut.status, 405, "PUT on .../snooze is 405");
          j.expect(
            /POST/.test(snoozePut.headers.get("allow") ?? "") &&
              /DELETE/.test(snoozePut.headers.get("allow") ?? ""),
            `snooze is written with POST and DELETE: Allow "${snoozePut.headers.get("allow")}"`
          );
          j.equal(
            (
              await request(`${base}/api/v1/attention/x/ack`, {
                method: "POST",
                body: { role: "pm" },
              })
            ).status,
            401,
            "an unauthenticated ack is refused"
          );
        }
      );

      await j.step(
        "/meta names the auth mode and the actor a dashboard write is attributed to",
        async () => {
          const meta = rec((await api("/meta")).json, "meta");
          j.equal(meta.authMode, "token", "a shared bearer token is the auth mode");
          j.equal(
            meta.actor,
            "shared-token",
            "its writes are attributed to the shared-token principal"
          );
        }
      );

      await j.step(
        "every /api/v1 list is a ListResult and honours limit and bad input",
        async () => {
          const lists = [
            "/insights",
            "/agents?includeOffline=true",
            "/sprints",
            "/milestones?status=all",
            "/events",
            "/audit",
          ];
          for (const path of lists) {
            const sep = path.includes("?") ? "&" : "?";
            const res = await api(`${path}${sep}limit=1`);
            j.equal(res.status, 200, `GET ${path} answers`);
            const page = listPage(res.json, path);
            j.expect(
              page.items.length <= 1,
              `${path}: limit=1 returned ${page.items.length} items`
            );
            if (page.hasMore) {
              j.expect(page.nextCursor !== undefined, `${path}: hasMore needs a cursor to walk on`);
              const next = listPage(
                (
                  await api(
                    `${path}${sep}limit=1&cursor=${encodeURIComponent(page.nextCursor ?? "")}`
                  )
                ).json,
                `${path} page 2`
              );
              j.expect(
                JSON.stringify(next.items[0]) !== JSON.stringify(page.items[0]),
                `${path}: the second page repeats the first item`
              );
            }
          }
          j.equal((await api("/insights?limit=0")).status, 400, "limit=0 is 400");
          j.equal((await api("/insights?limit=101")).status, 400, "limit above the cap is 400");
          j.equal((await api("/attention")).status, 400, "attention without a role is 400");
          j.equal((await api("/attention?role=ceo")).status, 400, "an unknown role is 400");
          j.equal((await api("/milestones?status=bogus")).status, 400, "a bad status is 400");
        }
      );

      await j.step(
        "Decision: can we ship - release_readiness without a milestone judges the nearest one and names it",
        async () => {
          const open = await api("/milestones?status=open&limit=100");
          const page = listPage(open.json, "open milestones");
          j.expect(
            page.items.some((m) => m.number === mvp.number),
            "the seed's MVP milestone is open"
          );
          const refOf = (m: Json) => [String(m.title), String(m.number)];

          const brief = await api("/briefs/release_readiness");
          j.equal(brief.status, 200, "no milestone is no longer a 400: it answers 200");
          const readiness = rec(rec(brief.json, "readiness brief").readiness, "readiness");
          const named = readiness.milestone;
          j.expect(
            typeof named === "string" && named !== "",
            "the answer names the milestone it judged"
          );
          if (!page.hasMore) {
            const now = Date.now();
            const dated = page.items
              .filter((m) => typeof m.dueDate === "string" && !Number.isNaN(Date.parse(m.dueDate)))
              .sort((a, b) => Date.parse(String(a.dueDate)) - Date.parse(String(b.dueDate)));
            const expected = dated.find((m) => Date.parse(String(m.dueDate)) >= now) ?? dated[0];
            if (expected) {
              j.expect(
                refOf(expected).includes(String(named)),
                `the nearest-due open milestone is "${expected.title}" (#${expected.number}), the brief judged "${String(named)}"`
              );
            }
          } else {
            j.expect(
              page.items.some((m) => refOf(m).includes(String(named))),
              `the judged milestone "${String(named)}" is not among the open milestones`
            );
          }
          j.expect(
            ["ready", "blocked", "unknown"].includes(String(readiness.verdict)),
            "the readiness carries a verdict"
          );

          const explicit = await api(
            `/briefs/release_readiness?milestone=${encodeURIComponent(mvp.title)}`
          );
          j.equal(explicit.status, 200, "an explicit milestone answers");
          const judged = rec(rec(explicit.json, "explicit brief").readiness, "readiness").milestone;
          j.expect(
            refOf({ title: mvp.title, number: mvp.number }).includes(String(judged)),
            `asking for "${mvp.title}" must judge it, got "${String(judged)}"`
          );
        }
      );

      // ---- the role pages' endpoints -----------------------------------------------------
      const tight = need(ctx.shared, "slip.tight");
      await j.step(
        "every brief endpoint answers 200, uncacheable, with the brief's own key, an envelope and calls inside the role's preset",
        async () => {
          for (const [name, spec] of Object.entries(BRIEFS)) {
            const res = await api(`/briefs/${name}?projectId=${encodeURIComponent(projectId)}`);
            j.equal(res.status, 200, `GET /briefs/${name} answers`);
            j.equal(res.headers.get("cache-control"), "no-store", `/briefs/${name} is no-store`);
            const body = rec(res.json, name);
            j.expect(body[spec.key] !== undefined, `/briefs/${name} carries "${spec.key}"`);
            j.equal(body.projectId, projectId, `/briefs/${name} names the project`);
            j.expect(typeof body.generatedAt === "string", `/briefs/${name} says when it was made`);
            j.expect(Array.isArray(body.caveats), `/briefs/${name} lists its caveats`);
            await expectSendable(sctx, j, body.nextActions, spec.role, `/briefs/${name}`, {
              execute: false,
            });
          }
          j.equal((await api("/briefs/no_such_brief")).status, 404, "an unknown brief is 404");
          j.equal((await api("/briefs/agent_scorecards?days=0")).status, 400, "days=0 is 400");
          j.equal(
            (await api("/briefs/agent_scorecards?days=9999")).status,
            400,
            "days above the cap is 400"
          );
          j.equal(
            (await api("/briefs/release_readiness?milestone=")).status,
            200,
            "an empty milestone means the nearest-due one"
          );
        }
      );

      await j.step(
        "Decision: same truth - exec_summary over HTTP says what the tool says, and the exec digest matches",
        async () => {
          // One snapshot for both reads.
          await entity(sctx, "insights", {
            action: "list",
            projectId,
            role: "exec",
            fresh: true,
            limit: 1,
          });
          const viaTool = await entity(sctx, "analytics", { action: "exec_summary", projectId });
          const viaApi = rec(
            (await api(`/briefs/exec_summary?projectId=${encodeURIComponent(projectId)}`)).json,
            "exec_summary"
          );
          // A linear burn is tokens used over the time since each budget window began, so two
          // reads a moment apart differ in its last digits: the text is compared without the rate,
          // the rate within 1 %.
          const burnless = (value: unknown): unknown =>
            JSON.parse(
              JSON.stringify(value ?? null).replace(/At \d+ tokens\/day/g, "At <burn> tokens/day")
            );
          // The forecast is now plus the remaining work at the measured rate, so it moves with
          // the clock too: compared within a minute, the rest of the milestone exactly.
          const { forecastAt: forecastApi, ...milestoneApi } = rec(viaApi.milestone, "milestone");
          const { forecastAt: forecastTool, ...milestoneTool } = rec(
            viaTool.milestone,
            "milestone"
          );
          for (const [key, a, b] of [
            ["verdict", viaApi.verdict, viaTool.verdict],
            ["headline", viaApi.headline, viaTool.headline],
            ["reasons", viaApi.reasons, viaTool.reasons],
            ["milestone", milestoneApi, milestoneTool],
          ] as const) {
            j.equal(burnless(a), burnless(b), `exec_summary.${key}: HTTP equals the tool`);
          }
          j.equal(
            typeof forecastApi,
            typeof forecastTool,
            "forecastAt is given by both or neither"
          );
          if (typeof forecastApi === "string" && typeof forecastTool === "string") {
            j.expect(
              Math.abs(Date.parse(forecastApi) - Date.parse(forecastTool)) <= 60_000,
              `milestone.forecastAt agrees within a minute (HTTP ${forecastApi}, tool ${forecastTool})`
            );
          }
          j.equal(
            rec(viaApi.milestone, "milestone").number,
            tight.milestone.number,
            "the nearest-due release is the tight fixture"
          );
          const spendApi = rec(viaApi.spend, "spend");
          const spendTool = rec(viaTool.spend, "spend");
          j.equal(spendApi.usedTokens, spendTool.usedTokens, "spend.usedTokens agrees");
          j.equal(spendApi.totalTokens, spendTool.totalTokens, "spend.totalTokens agrees");
          j.equal(
            typeof spendApi.burnPerDay,
            typeof spendTool.burnPerDay,
            "spend.burnPerDay is measured on both or neither"
          );
          if (typeof spendApi.burnPerDay === "number" && typeof spendTool.burnPerDay === "number") {
            j.expect(
              Math.abs(spendApi.burnPerDay - spendTool.burnPerDay) <=
                0.01 * Math.max(spendApi.burnPerDay, spendTool.burnPerDay),
              `spend.burnPerDay agrees within 1 % (HTTP ${spendApi.burnPerDay}, tool ${spendTool.burnPerDay})`
            );
          }
          j.equal(
            arr(viaApi.decisions, "decisions").map((d) => rec(d, "decision").question),
            arr(viaTool.decisions, "decisions").map((d) => rec(d, "decision").question),
            "the decisions waiting on the exec agree"
          );
          const mcp = await entity(sctx, "insights", { action: "list", projectId, role: "exec" });
          const dash = await attentionOf(api, "exec", projectId);
          j.equal(
            dash.map((i) => i.id),
            idsOf(mcp, "exec digest"),
            "GET /attention?role=exec lists the tool's exec digest in order"
          );
        }
      );

      await j.step(
        "chart briefs: velocity, burndown and cycle time take their options, reject bad ones, and velocity equals the tool's numbers",
        async () => {
          const pid = encodeURIComponent(projectId);
          await freshSnapshot(sctx);
          const viaTool = await entity(sctx, "analytics", {
            action: "sprint_velocity",
            projectId,
            lastN: 6,
          });
          const chart = rec(
            (await api(`/briefs/velocity_chart?projectId=${pid}&lastN=6`)).json,
            "velocity_chart"
          );
          j.equal(chart.unit, viaTool.unit, "velocity_chart counts in the tool's unit");
          const sprints = arr(chart.sprints, "velocity_chart.sprints").map((s) => rec(s, "sprint"));
          const iterations = arr(viaTool.iterations, "sprint_velocity.iterations").map((s) =>
            rec(s, "iteration")
          );
          j.expect(
            sprints.length > 0,
            "the seed project has sprints, so velocity_chart lists them"
          );
          j.equal(
            sprints.map((s) => String(s.id)).sort(),
            iterations.map((s) => String(s.iterationId)).sort(),
            "velocity_chart lists the same sprints as sprint_velocity"
          );
          for (const s of sprints) {
            const it = iterations.find((i) => i.iterationId === s.id);
            j.expect(it !== undefined, `sprint_velocity knows ${String(s.id)}`);
            if (!it) continue;
            j.equal(s.title, it.title, `${String(s.id)}: title`);
            j.equal(s.inProgress, it.inProgress, `${String(s.id)}: inProgress`);
            j.equal(
              s.committed,
              chart.unit === "points" ? it.committedPoints : it.committedItems,
              `${String(s.id)}: committed equals the tool's`
            );
            j.equal(
              s.completed,
              chart.unit === "points" ? it.completedPoints : it.completedItems,
              `${String(s.id)}: completed equals the tool's`
            );
            j.expect(
              Number(s.completed) <= Number(s.committed) || s.committed === 0,
              `${String(s.id)}: completed work cannot exceed what was committed`
            );
          }
          j.equal(
            chart.averageCompleted ?? null,
            viaTool.averageCompleted ?? null,
            "the average completed equals the tool's"
          );
          const last2 = rec(
            (await api(`/briefs/velocity_chart?projectId=${pid}&lastN=2`)).json,
            "lastN=2"
          );
          j.expect(arr(last2.sprints, "sprints").length <= 2, "lastN=2 reports at most 2 sprints");
          j.equal(
            arr(last2.sprints, "sprints").map((s) => rec(s, "s").id),
            sprints.slice(-2).map((s) => s.id),
            "lastN keeps the most recent sprints"
          );
          j.equal((await api("/briefs/velocity_chart?lastN=0")).status, 400, "lastN=0 is 400");
          j.equal(
            (await api("/briefs/velocity_chart?lastN=999")).status,
            400,
            "lastN above the cap is 400"
          );

          // Burndown: the sprint asked for is the sprint drawn; an unknown one is a 404.
          const target = sprints[sprints.length - 1];
          const sprintId = str(target?.id, "latest sprint id");
          const burn = rec(
            (
              await api(
                `/briefs/burndown_chart?projectId=${pid}&sprintId=${encodeURIComponent(sprintId)}`
              )
            ).json,
            "burndown_chart"
          );
          const drawn = rec(burn.burndown, "burndown_chart.burndown");
          j.equal(
            rec(drawn.sprint, "sprint").id,
            sprintId,
            "burndown_chart draws the sprint asked for"
          );
          const toolBurn = await entity(sctx, "analytics", {
            action: "sprint_burndown",
            projectId,
            sprintId,
          });
          j.equal(drawn.unit, toolBurn.unit, "burndown_chart counts in the tool's unit");
          j.equal(
            arr(drawn.days, "days").map((d) => rec(d, "day").date),
            arr(toolBurn.days, "tool days").map((d) => rec(d, "day").date),
            "burndown_chart has the tool's days"
          );
          j.equal(
            (await api(`/briefs/burndown_chart?projectId=${pid}&sprintId=no-such-sprint`)).status,
            404,
            "an unknown sprintId is 404"
          );

          // Cycle time: window and agent are echoed; the distribution is consistent with itself.
          const team = rec(
            (await api(`/briefs/cycle_time_chart?projectId=${pid}&days=30`)).json,
            "cycle team"
          );
          const hours = arr(team.hours, "hours").map(Number);
          j.equal(team.windowDays, 30, "cycle_time_chart echoes the window");
          j.equal(team.count, hours.length, "count is the number of measured durations");
          j.equal(
            hours,
            [...hours].sort((a, b) => a - b),
            "durations are ascending"
          );
          if (team.p50Hours !== undefined && team.p85Hours !== undefined) {
            j.expect(Number(team.p50Hours) <= Number(team.p85Hours), "p50 is not above p85");
          }
          const one = rec(
            (await api(`/briefs/cycle_time_chart?projectId=${pid}&agentId=no-such-agent&days=7`))
              .json,
            "cycle agent"
          );
          j.equal(one.agentId, "no-such-agent", "cycle_time_chart echoes the agent");
          j.equal(one.windowDays, 7, "cycle_time_chart echoes days=7");
          j.equal(one.count, 0, "an agent with no closed work has no durations");
          j.expect(
            Number(one.count) <=
              Number(
                rec(
                  (await api(`/briefs/cycle_time_chart?projectId=${pid}&days=7`)).json,
                  "cycle 7d"
                ).count
              ),
            "one agent's work is part of the team's"
          );
          j.equal((await api("/briefs/cycle_time_chart?days=0")).status, 400, "days=0 is 400");
        }
      );

      await j.step(
        "Decision: same truth - inflight_etas and policy_vs_actual say over HTTP what analytics says, and the limits are /policy's",
        async () => {
          const pid = encodeURIComponent(projectId);
          await freshSnapshot(sctx);
          const etaTool = await brief(sctx, "inflight_etas");
          const etaApi = rec(
            (await api(`/briefs/inflight_etas?projectId=${pid}`)).json,
            "inflight_etas"
          );
          j.equal(etaApi.total, etaTool.total, "inflight_etas: the same number of items in flight");
          j.equal(
            etaApi.basis ?? null,
            etaTool.basis ?? null,
            "inflight_etas: the same cycle-time basis"
          );
          const verdicts = (body: Json) =>
            arr(body.items, "items").map((i) => {
              const item = rec(i, "item");
              return {
                task: rec(item.task, "task").number,
                pace: item.pace,
                startedAt: item.startedAt,
                expectedAt: item.expectedAt ?? null,
                slowTailAt: item.slowTailAt ?? null,
              };
            });
          j.equal(
            verdicts(etaApi),
            verdicts(etaTool),
            "inflight_etas: same verdict and expected dates per item"
          );
          j.equal(
            arr(etaApi.agents, "agents").map((a) => {
              const r = rec(a, "agent");
              return [
                r.agentId,
                r.items,
                r.pastTypical,
                r.firstDoneAt ?? null,
                r.allDoneAt ?? null,
              ];
            }),
            arr(etaTool.agents, "agents").map((a) => {
              const r = rec(a, "agent");
              return [
                r.agentId,
                r.items,
                r.pastTypical,
                r.firstDoneAt ?? null,
                r.allDoneAt ?? null,
              ];
            }),
            "inflight_etas: same per-agent roll-up"
          );

          const polApi = rec(
            (await api(`/briefs/policy_vs_actual?projectId=${pid}`)).json,
            "policy_vs_actual"
          );
          const polTool = await brief(sctx, "policy_vs_actual");
          const rowsApi = arr(polApi.rows, "rows").map((r) => rec(r, "row"));
          const rowsTool = arr(polTool.rows, "rows").map((r) => rec(r, "row"));
          j.equal(
            rowsApi.map((r) => r.key),
            rowsTool.map((r) => r.key),
            "policy_vs_actual: same rows in the same order"
          );
          j.equal(
            polApi.breached,
            polTool.breached,
            "policy_vs_actual: same number of breached limits"
          );
          for (const row of rowsApi) {
            const other = rowsTool.find((r) => r.key === row.key);
            j.expect(other !== undefined, `the tool has the ${String(row.key)} row`);
            if (!other) continue;
            j.equal(row.limit, other.limit, `${String(row.key)}: same limit`);
            j.equal(row.status, other.status, `${String(row.key)}: same status`);
            j.equal(row.breaches, other.breaches, `${String(row.key)}: same breaches`);
            j.equal(row.overridden, other.overridden, `${String(row.key)}: same overridden flag`);
            j.expect(
              (row.actual === undefined) === (other.actual === undefined) &&
                Math.abs(Number(row.actual ?? 0) - Number(other.actual ?? 0)) <= 1,
              `${String(row.key)}: same worst figure (${String(row.actual)} vs ${String(other.actual)})`
            );
          }

          const policy = rec((await api("/policy")).json, "policy");
          const thresholds = rec(rec(policy.team, "team").insightThresholds, "insightThresholds");
          const effective = rec(thresholds.effective, "effective");
          const overridden = arr(thresholds.overridden, "overridden");
          for (const row of rowsApi) {
            const key = ROW_THRESHOLD[String(row.key)];
            if (key === undefined) continue;
            j.equal(row.limit, effective[key], `${String(row.key)}: the limit is policy's ${key}`);
            j.equal(
              row.overridden,
              overridden.includes(key),
              `${String(row.key)}: overridden matches policy's overridden list`
            );
          }
          const silence = rowsApi.find((r) => r.key === "stale_agent");
          const stale = rec(
            rec(policy.stale, "policy.stale").insightsAndBriefs,
            "insightsAndBriefs"
          );
          j.equal(
            silence?.limit,
            stale.defaultMinutes,
            "stale_agent: the limit is policy's stale default"
          );
          for (const row of rowsApi) {
            j.expect(
              row.status === "breached" ? Number(row.breaches) > 0 : Number(row.breaches) === 0,
              `${String(row.key)}: breached means at least one breach, otherwise none`
            );
          }

          // The plan a PM previews is the plan the tool previews.
          const planApi = rec(
            (await api(`/briefs/sprint_plan_preview?projectId=${pid}&capacity=5`)).json,
            "plan"
          );
          const planTool = await brief(sctx, "sprint_plan_preview", { capacity: 5 });
          j.equal(
            planApi.plan,
            planTool.plan,
            "sprint_plan_preview: same plan for the same capacity"
          );
          j.equal(planApi.exclusions, planTool.exclusions, "sprint_plan_preview: same exclusions");
          j.equal(
            (await api("/briefs/sprint_plan_preview?capacity=-3")).status,
            400,
            "a negative capacity is 400"
          );
        }
      );

      await j.step(
        "Decision: what changed since the last update - an issue closed after the status update was posted is in delta.shipped",
        async () => {
          const pid = encodeURIComponent(projectId);
          const draftOf = async () => {
            await freshSnapshot(sctx);
            return rec((await api(`/briefs/status_draft?projectId=${pid}`)).json, "status_draft");
          };
          const first = await draftOf();
          const post = parseNextActions(first.nextActions, "status_draft nextActions")[0];
          j.expect(
            post?.tool === "manage_status_updates",
            "the draft offers the call that posts it"
          );
          if (!post) return;
          const posted = dataOf(await act(sctx, post.tool, post.args), "posted status update");
          // GitHub offers no delete mutation for status updates: record it without cleanup.
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "status-update",
            id: str(posted.id, "status update id"),
          });

          const issue = await createIssue(
            ctx,
            JOURNEY,
            "delta-shipped",
            "Seed status delta fixture",
            "Closed after the status update to show up in the next draft's delta.",
            []
          );
          poolIssues.push(issue.number);
          await addToProject(ctx, JOURNEY, [issue]);

          const before = await pollUntil(
            "the draft compares against the posted update",
            draftOf,
            (d) => d.delta !== undefined,
            { timeoutMs: 60_000, everyMs: 4_000 }
          );
          const deltaBefore = rec(before.delta, "delta");
          j.equal(
            rec(deltaBefore.since, "since").status,
            post.args.status,
            "delta is against the update just posted"
          );
          j.expect(
            !arr(deltaBefore.shipped, "shipped").some((r) => rec(r, "ref").number === issue.number),
            "an open issue is not shipped"
          );

          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(issue.number),
            status: "closed",
          });
          const after = await pollUntil(
            "the closed issue shows up as shipped",
            draftOf,
            (d) =>
              arr(rec(d.delta, "delta").shipped, "shipped").some(
                (r) => rec(r, "ref").number === issue.number
              ),
            { timeoutMs: 60_000, everyMs: 4_000 }
          );
          const delta = rec(after.delta, "delta");
          j.equal(
            rec(arr(delta.shipped, "shipped")[0], "newest").number,
            issue.number,
            "shipped lists the newest close first"
          );
          j.expect(
            Number(delta.shippedTotal) >= 1,
            "shippedTotal counts the issue closed since the update"
          );
        }
      );

      await j.step(
        "task, milestone, insight and agent pages read the same entities the tools do",
        async () => {
          const tasks = need(ctx.shared, "work.tasks");
          const chain = need(ctx.shared, "work.blockedChain");
          const [root, blocked] = chain;
          if (root === undefined || blocked === undefined)
            throw new Error("the seed's blocked chain is shorter than two");
          const page = rec(
            (await api(`/tasks/${blocked}?projectId=${encodeURIComponent(projectId)}`)).json,
            "task page"
          );
          const task = rec(page.task, "task");
          j.equal(task.number, blocked, "the task page is the issue asked for");
          const viaTool = await entity(sctx, "manage_issues", {
            action: "get",
            issueId: String(blocked),
          });
          j.equal(task.title, viaTool.title, "the title is the issue's title");
          j.expect(
            arr(task.blockedBy, "blockedBy").includes(root),
            `#${blocked} is blocked by #${root}, the chain's root`
          );
          j.equal(page.claim, null, "nobody holds a blocked task");
          j.expect(
            Array.isArray(page.workProducts) && Array.isArray(page.reviews),
            "work products and reviews are lists"
          );
          j.expect(Array.isArray(page.caveats), "caveats are a list");
          const anyTask = tasks[0];
          if (anyTask === undefined) throw new Error("the seed has no tasks");
          j.equal(
            (await api(`/tasks/${anyTask.number}`)).status,
            200,
            "a task without ?projectId still answers"
          );
          j.equal((await api("/tasks/abc")).status, 400, "a task id that is not a number is 400");
          j.equal((await api("/tasks/0")).status, 400, "task 0 is 400");
          j.equal((await api("/tasks/99999999")).status, 404, "an unknown task is 404");

          const ms = rec(
            (
              await api(
                `/milestones/${tight.milestone.number}?projectId=${encodeURIComponent(projectId)}`
              )
            ).json,
            "milestone page"
          );
          const metrics = rec(ms.metrics, "metrics");
          const viaMetrics = await entity(sctx, "manage_milestones", {
            action: "get_metrics",
            milestoneId: String(tight.milestone.number),
          });
          j.equal(metrics.openIssues, viaMetrics.openIssues, "open issues agree with get_metrics");
          j.equal(
            metrics.closedIssues,
            viaMetrics.closedIssues,
            "closed issues agree with get_metrics"
          );
          j.equal(metrics.openIssues, tight.open.length, "the fixture's five open items");
          j.equal(rec(ms.health, "health").verdict, "off_track", "the forecast is off track");
          const items = rec(ms.items, "items");
          j.equal(
            rec(items.counts, "counts").open,
            tight.open.length,
            "the milestone's items by state agree"
          );
          j.expect(
            typeof items.groups === "object" && Array.isArray(items.blockedByCause),
            "items come grouped, blocked work by cause"
          );
          j.equal((await api("/milestones/0")).status, 400, "milestone 0 is 400");
          j.equal((await api("/milestones/99999999")).status, 404, "an unknown milestone is 404");

          const raised = listPage(
            (await api(`/insights?projectId=${encodeURIComponent(projectId)}&limit=5`)).json,
            "insights"
          );
          j.expect(raised.items.length >= 1, "the project raises insights");
          const first = raised.items[0];
          if (first === undefined) throw new Error("the project raises no insight");
          const one = rec(
            (
              await api(
                `/insights/${encodeURIComponent(str(first.id, "insight id"))}?projectId=${encodeURIComponent(projectId)}`
              )
            ).json,
            "insight page"
          );
          j.equal(one.projectId, projectId, "the insight page names the project");
          j.equal(rec(one.insight, "insight").id, first.id, "and is the insight asked for");
          j.equal(
            (await api(`/insights/no-such-insight?projectId=${encodeURIComponent(projectId)}`))
              .status,
            404,
            "an unknown insight is 404"
          );

          const engineer = need(ctx.shared, "agents.engineerA");
          const agent = rec(
            (
              await api(
                `/agents/${encodeURIComponent(engineer.agentId)}?projectId=${encodeURIComponent(projectId)}`
              )
            ).json,
            "agent page"
          );
          const viaState = dataOf(
            await act(sctx, "agent_work", { action: "get_my_state", agentId: engineer.agentId }),
            "get_my_state"
          );
          j.equal(
            rec(agent.agent, "agent").name,
            rec(viaState.agent, "agent").name,
            "the agent page is get_my_state"
          );
          j.equal(rec(agent.agent, "agent").id, engineer.agentId, "for the agent asked for");
          j.expect(
            agent.heartbeat !== undefined && Array.isArray(agent.caveats),
            "heartbeat and caveats are there"
          );
          if (agent.scorecard !== undefined) {
            j.equal(
              rec(agent.scorecard, "scorecard").agentId,
              engineer.agentId,
              "a scorecard is the agent's own"
            );
          }
          j.equal((await api("/agents/no-such-agent")).status, 404, "an unknown agent is 404");
        }
      );

      await j.step(
        "policy, setup, audit summary and projects: the operator pages tell what the tools tell",
        async () => {
          const policy = rec((await api("/policy")).json, "policy");
          const viaTool = await entity(sctx, "system", { action: "policy" });
          j.equal(rec(policy.actions, "actions").readOnly, false, "this server accepts writes");
          j.equal(
            rec(policy.repos, "repos").configured,
            `${ctx.owner}/${ctx.repo}`,
            "the configured repository"
          );
          j.equal(
            rec(rec(policy.team, "team").workLoop, "workLoop"),
            rec(rec(viaTool.team, "team").workLoop, "workLoop"),
            "the work-loop policy is system policy's"
          );
          j.equal(
            rec(rec(policy.team, "team").insights, "insights"),
            rec(rec(viaTool.team, "team").insights, "insights"),
            "the insight policy is system policy's"
          );

          const setup = rec((await api("/setup")).json, "setup");
          const viaSetup = await entity(sctx, "system", { action: "setup_readiness" });
          const statuses = (body: Json) =>
            Object.fromEntries(
              arr(body.capabilities, "capabilities").map((c) => [
                String(rec(c, "capability").capability),
                String(rec(c, "capability").status),
              ])
            );
          j.equal(
            statuses(setup),
            statuses(viaSetup),
            "GET /setup lists the tool's capability statuses"
          );
          j.equal(
            statuses(setup).dashboard === "ready" || statuses(setup).dashboard === "unavailable",
            true,
            "the dashboard capability is judged"
          );

          const summary = rec((await api("/audit/summary")).json, "audit summary");
          const viaAudit = await entity(sctx, "system", { action: "audit_summary" });
          j.equal(summary.total, viaAudit.total, "the audit total agrees");
          j.equal(summary.byTool, viaAudit.byTool, "by tool agrees");
          j.equal(summary.refusals, viaAudit.refusals, "refusals agree");
          j.equal(summary.errors, viaAudit.errors, "errors agree");
          j.equal(
            (await api("/audit/summary?since=yesterday")).status,
            400,
            "a since that is not an instant is 400"
          );

          const projects = listPage((await api("/projects?limit=100")).json, "projects");
          j.expect(
            projects.items.some((p) => p.id === projectId),
            "the seed project is among the repository's projects"
          );
          j.equal((await api("/projects?status=bogus")).status, 400, "a bad status is 400");
        }
      );

      // ---- /ui ---------------------------------------------------------------------------
      await j.step("/ui serves the built SPA anonymously (or says how to build it)", async () => {
        const built = existsSync(join(process.cwd(), "build", "ui", "index.html"));
        // A browser navigation asks for HTML; the SPA fallback is for it alone.
        const asBrowser = { headers: { Accept: "text/html,application/xhtml+xml" } };
        const index = await request(`${base}/ui/`, asBrowser);
        if (built) {
          j.equal(index.status, 200, "/ui/ serves index.html");
          j.expect(
            /text\/html/.test(index.headers.get("content-type") ?? ""),
            "index.html is served as text/html"
          );
          j.expect(/<html|<!doctype html/i.test(index.text), "the body is the SPA page");
          j.expect(
            index.headers.get("cache-control") === "no-cache",
            `index.html must always revalidate (Cache-Control: no-cache), got ${String(index.headers.get("cache-control"))}`
          );
          j.expect(!/"items"/.test(index.text), "the page itself carries no project data");
          // The server sets no Content-Security-Policy of its own (none is mounted in
          // src/infrastructure/http); if one ever is, it must not forbid the SPA's own scripts.
          const csp = index.headers.get("content-security-policy");
          if (csp !== null) {
            j.expect(
              /script-src[^;]*'self'|default-src[^;]*'self'/.test(csp),
              `a Content-Security-Policy on /ui must allow the SPA's own scripts: ${csp}`
            );
          }

          // The mount without its trailing slash, and the hash route the SPA uses (the fragment is
          // never sent, so the server answers the shell either way).
          const bare = await request(`${base}/ui`, asBrowser);
          j.equal(bare.status, 200, "/ui (no trailing slash) serves the shell");
          const hash = await request(`${base}/ui/#/exec`, asBrowser);
          j.equal(hash.status, 200, "/ui/#/exec serves the shell");
          j.equal(hash.text, index.text, "a deep hash link is the same shell as /ui/");

          // A path-style client route falls back to the shell for browsers only.
          const deep = await request(`${base}/ui/agents/some-agent`, asBrowser);
          j.equal(deep.status, 200, "a client-side route falls back to index.html");
          j.equal(deep.text, index.text, "the fallback is the shell itself");
          const apiClient = await request(`${base}/ui/agents/some-agent`);
          j.equal(
            apiClient.status,
            404,
            "a client that does not ask for HTML gets a 404, not the shell"
          );

          // A static asset the shell references: served with its type, immutable, not the shell.
          const assetPaths = [...index.text.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)]
            .map((m) => m[1] as string)
            .slice(0, 4);
          j.expect(
            assetPaths.length > 0,
            `index.html references no /assets file: ${index.text.slice(0, 300)}`
          );
          for (const assetPath of assetPaths) {
            const url = new URL(assetPath, `${base}/ui/`).toString();
            const asset = await request(url);
            j.equal(asset.status, 200, `${assetPath} is served`);
            j.expect(
              /javascript|css/.test(asset.headers.get("content-type") ?? ""),
              `${assetPath} has a script or style content type, got ${String(asset.headers.get("content-type"))}`
            );
            j.expect(
              /immutable/.test(asset.headers.get("cache-control") ?? ""),
              `${assetPath} is a hashed asset and must be immutable, got ${String(asset.headers.get("cache-control"))}`
            );
            j.expect(
              !/<!doctype html/i.test(asset.text.slice(0, 200)),
              `${assetPath} is not the shell`
            );
          }

          // Unknown and unsafe paths: 404 (or 403 for traversal), never the shell, never a file
          // outside the UI directory.
          const missing = await request(
            `${base}/ui/assets/missing-${randomBytes(4).toString("hex")}.js`
          );
          j.equal(missing.status, 404, "an unknown asset is a 404");
          j.expect(
            !/<!doctype html/i.test(missing.text),
            "an unknown asset is not answered with the shell"
          );
          const traversal = await request(`${base}/ui/..%2f..%2fpackage.json`, asBrowser);
          j.expect(
            traversal.status === 403 || traversal.status === 404,
            `a traversal path must be refused (403/404), got ${traversal.status}`
          );
          j.expect(
            !/"name"\s*:/.test(traversal.text),
            "a traversal path never serves a file outside the UI"
          );
          const dotfile = await request(`${base}/ui/.env`, asBrowser);
          j.expect(
            dotfile.status !== 200 || /<!doctype html/i.test(dotfile.text),
            "dotfiles are never served as files"
          );
        } else {
          j.equal(index.status, 503, "an unbuilt UI answers 503, not a bare 404");
          j.expect(
            /build/i.test(index.text),
            `the 503 must say how to build the UI: ${index.text}`
          );
        }
      });

      // ---- A2A ---------------------------------------------------------------------------
      await j.step("A2A: the agent card is public, the RPC endpoint is not", async () => {
        const card = await request(`${base}/.well-known/agent-card.json`);
        j.equal(card.status, 200, "the agent card needs no credential");
        const body = rec(card.json, "agent card");
        const skills = arr(body.skills, "card.skills").map((s) => String(rec(s, "skill").id));
        j.equal(
          [...skills].sort(),
          ["create_task", "track_task"],
          "the card offers its two skills"
        );
        const iface = rec(arr(body.supportedInterfaces, "interfaces")[0], "interface");
        j.expect(
          String(iface.url).endsWith("/a2a") && String(iface.url).startsWith(base),
          `the card advertises this server's /a2a: ${String(iface.url)}`
        );
        const rpc = { jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} };
        j.equal(
          (await request(`${base}/a2a`, { method: "POST", body: rpc })).status,
          401,
          "/a2a without a token is 401"
        );
        j.equal(
          (await request(`${base}/a2a`, { method: "POST", token: "wrong", body: rpc })).status,
          401,
          "/a2a with a wrong token is 401"
        );
      });

      await j.step(
        "A2A: delegate a task over JSON-RPC, read it back, cancel it; the GitHub issue closes",
        async () => {
          const authed: typeof fetch = (input, init) =>
            fetch(input, {
              ...init,
              headers: {
                ...(init?.headers as Record<string, string> | undefined),
                Authorization: `Bearer ${token}`,
              },
            });
          const factory = new ClientFactory(
            ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
              transports: [new JsonRpcTransportFactory({ fetchImpl: authed })],
              cardResolver: new DefaultAgentCardResolver({ fetchImpl: authed }),
            })
          );
          const client = await factory.createFromUrl(base);
          const title = `Seed A2A task [${ctx.runId}]`;
          const sent = (await client.sendMessage(
            a2aMessage(`${title}\n\nDelegated over A2A by the surfaces-parity journey.`)
          )) as Task;
          const number = Number(sent.id);
          j.expect(
            Number.isInteger(number) && number > 0,
            `the task id is an issue number: ${sent.id}`
          );
          poolIssues.push(number);
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "issue",
            id: String(number),
            number,
            cleanup: {
              tool: "manage_issues",
              args: { action: "update", issueId: String(number), status: "closed" },
            },
          });
          j.equal(sent.status?.state, TaskState.TASK_STATE_SUBMITTED, "a new task is submitted");

          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(number),
          });
          j.equal(issue.title, title, "the A2A task is the GitHub issue, titled by the first line");

          const fetched = await client.getTask({
            tenant: "",
            id: sent.id,
            historyLength: undefined,
          });
          j.equal(fetched.status?.state, TaskState.TASK_STATE_SUBMITTED, "GetTask agrees");

          const canceled = await client.cancelTask({
            tenant: "",
            id: sent.id,
            metadata: undefined,
          });
          j.equal(
            canceled.status?.state,
            TaskState.TASK_STATE_CANCELED,
            "an unclaimed task cancels"
          );
          const after = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(number),
          });
          j.equal(
            String(after.status ?? after.state).toLowerCase(),
            "closed",
            "cancelling the A2A task closed the issue"
          );
        }
      );

      // ---- same truth --------------------------------------------------------------------
      await j.step(
        "Decision: same truth - MCP insights, GET /api/v1/attention and the AG-UI snapshot agree for role em",
        async () => {
          const mcp = await entity(sctx, "insights", { action: "list", projectId, role: "em" });
          const dashboard = rec(
            (await api(`/attention?role=em&projectId=${encodeURIComponent(projectId)}`)).json,
            "attention"
          );

          const agui = await SseReader.open(`${base}/agui`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              threadId: `seed-parity-${ctx.runId}`,
              runId: `run-${ctx.runId}`,
              state: {},
              messages: [],
              tools: [],
              context: [],
              forwardedProps: { role: "em", projectId },
            }),
          });
          closers.push(() => agui.close());
          const frame = await agui.waitFor(
            "STATE_SNAPSHOT",
            (f) => isRecord(f.data) && f.data.type === "STATE_SNAPSHOT",
            60_000
          );
          const state = rec(rec(frame.data, "snapshot frame").snapshot, "AG-UI state");
          j.equal(state.role, "em", "the snapshot is shaped for the asked role");
          const aguiAttention = rec(state.attention, "AG-UI state.attention");

          const fromMcp = idsOf(mcp, "MCP digest");
          const fromApi = idsOf(dashboard, "dashboard digest");
          const fromAgui = idsOf(aguiAttention, "AG-UI digest");
          j.expect(fromMcp.length >= 1, "the seed project raises at least one insight for em");
          j.equal(
            fromApi,
            fromMcp,
            "GET /api/v1/attention lists the MCP digest's insights in order"
          );
          j.equal(fromAgui, fromMcp, "the AG-UI snapshot lists the MCP digest's insights in order");
          j.equal(dashboard.total, mcp.total, "the dashboard total equals the MCP total");
          j.equal(aguiAttention.total, mcp.total, "the AG-UI total equals the MCP total");
          j.equal(
            rec(dashboard.suppressed, "dashboard.suppressed"),
            rec(mcp.suppressed, "mcp.suppressed"),
            "what was hidden is reported identically"
          );
          j.equal(
            rec(aguiAttention.suppressed, "agui.suppressed"),
            rec(mcp.suppressed, "mcp.suppressed"),
            "the AG-UI snapshot reports the same hidden count"
          );

          // Every surfaced insight is a real, raised insight: the unfiltered list contains it.
          const all = listPage(
            (await api(`/insights?projectId=${encodeURIComponent(projectId)}&limit=100`)).json,
            "all insights"
          );
          if (!all.hasMore) {
            const known = new Set(all.items.map((i) => String(i.id)));
            for (const id of fromMcp) {
              j.expect(
                known.has(id),
                `insight ${id} is in the em digest but not in /api/v1/insights`
              );
            }
          }
        }
      );

      // ---- dashboard writes: ack and snooze ---------------------------------------------
      const post = (path: string, body: unknown, tokenOverride: string | undefined = token) =>
        request(`${base}/api/v1${path}`, { method: "POST", token: tokenOverride, body });
      await j.step(
        "a viewer acknowledges and snoozes insights: it hides them for that role only, expires, is audited under the viewer, and unsnooze restores it",
        async () => {
          const pm = await attentionOf(api, "pm", projectId);
          const em = await attentionOf(api, "em", projectId);
          const firstPm = pm[0];
          const firstEm = em[0];
          if (firstPm === undefined || firstEm === undefined) {
            throw new Error("the seed project raises no insight for pm and em");
          }
          const ackId = firstPm.id;
          const snoozeId = firstEm.id;
          const query = `?projectId=${encodeURIComponent(projectId)}`;

          const acked = await post(`/attention/${encodeURIComponent(ackId)}/ack${query}`, {
            role: "pm",
            ttlHours: 0.05,
          });
          j.equal(acked.status, 200, `ack answers 200: ${acked.text.slice(0, 200)}`);
          j.equal(acked.headers.get("cache-control"), "no-store", "a write is no-store too");
          const ack = rec(rec(rec(acked.json, "ack result").data, "data").ack, "ack");
          j.equal(ack.role, "pm", "the ack is for the role asked");
          j.equal(ack.by, "shared-token", "attributed to the viewer's principal");
          j.expect(
            typeof ack.expiresAt === "string" &&
              Date.parse(ack.expiresAt) - Date.now() < 0.06 * 3_600_000 &&
              Date.parse(ack.expiresAt) > Date.now(),
            `a 3-minute ack expires in 3 minutes, got ${String(ack.expiresAt)}`
          );
          j.expect(
            Array.isArray(rec(acked.json, "ack result").nextActions),
            "and offers its next calls"
          );
          const hidden = await attentionOf(api, "pm", projectId);
          j.expect(
            !hidden.some((i) => i.id === ackId),
            "the acknowledged insight left the pm digest"
          );
          const emStill = await attentionOf(api, "em", projectId);
          j.expect(
            emStill.some((i) => i.id === snoozeId),
            "other roles still see their insights"
          );
          const viaTool = idsOf(
            await entity(sctx, "insights", { action: "list", projectId, role: "pm", limit: 50 }),
            "pm digest"
          );
          j.expect(!viaTool.includes(ackId), "the tool hides it too: one state, two surfaces");

          const until = new Date(Date.now() + 3_600_000).toISOString();
          const snoozed = await post(`/attention/${encodeURIComponent(snoozeId)}/snooze${query}`, {
            role: "em",
            until,
          });
          j.equal(snoozed.status, 200, `snooze answers 200: ${snoozed.text.slice(0, 200)}`);
          j.expect(
            !(await attentionOf(api, "em", projectId)).some((i) => i.id === snoozeId),
            "a snoozed insight leaves the digest"
          );
          const removed = await request(
            `${base}/api/v1/attention/${encodeURIComponent(snoozeId)}/snooze?role=em`,
            { method: "DELETE", token }
          );
          j.equal(removed.status, 200, "unsnooze answers 200");
          j.equal(
            rec(rec(removed.json, "unsnooze").data, "data").removed,
            true,
            "and says it removed one"
          );
          j.expect(
            (await attentionOf(api, "em", projectId)).some((i) => i.id === snoozeId),
            "unsnooze brings the insight back"
          );
          const again = await request(
            `${base}/api/v1/attention/${encodeURIComponent(snoozeId)}/snooze?role=em`,
            { method: "DELETE", token }
          );
          j.equal(
            rec(rec(again.json, "unsnooze").data, "data").removed,
            false,
            "a second unsnooze removes nothing"
          );

          const log = listPage((await api("/audit?limit=50")).json, "audit");
          for (const [action, target] of [
            ["ack", ackId],
            ["snooze", snoozeId],
            ["unsnooze", snoozeId],
          ] as const) {
            j.expect(
              log.items.some(
                (e) =>
                  e.tool === "insights" &&
                  e.action === action &&
                  e.target === `insight:${target}` &&
                  e.actor === "shared-token" &&
                  e.outcome === "success"
              ),
              `the audit log records ${action} of ${target} under shared-token`
            );
          }
        }
      );

      await j.step(
        "dashboard writes refuse what they should: bad bodies, a wrong content type, an unknown insight, the wrong role, a past snooze",
        async () => {
          const any = (await attentionOf(api, "pm", projectId)).find(() => true);
          const id = encodeURIComponent(any?.id ?? "x");
          const query = `?projectId=${encodeURIComponent(projectId)}`;
          const bad = async (
            path: string,
            body: unknown,
            status: number,
            what: string,
            code?: string
          ) => {
            const res = await post(path, body);
            j.equal(res.status, status, `${what}: ${res.text.slice(0, 160)}`);
            if (code !== undefined)
              j.equal(rec(res.json, what).code, code, `${what}: the code is ${code}`);
          };
          await bad(
            `/attention/${id}/ack${query}`,
            { ttlHours: 1 },
            400,
            "an ack without a role is 400"
          );
          await bad(
            `/attention/${id}/ack${query}`,
            { role: "pm", surprise: true },
            400,
            "an unknown field is 400"
          );
          await bad(
            `/attention/${id}/ack${query}`,
            { role: "pm", ttlHours: 0 },
            400,
            "a zero ttl is 400"
          );
          await bad(`/attention/${id}/ack${query}`, { role: "ceo" }, 400, "an unknown role is 400");
          await bad(
            `/attention/no-such-insight/ack${query}`,
            { role: "pm" },
            404,
            "an unknown insight is 404",
            "INSIGHT_NOT_FOUND"
          );
          await bad(
            `/attention/${id}/snooze${query}`,
            { role: "pm", until: new Date(Date.now() - 3_600_000).toISOString() },
            400,
            "a snooze that ends in the past is 400",
            "INVALID_SNOOZE_UNTIL"
          );
          const text = await fetch(`${base}/api/v1/attention/${id}/ack${query}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
            body: JSON.stringify({ role: "pm" }),
          });
          j.equal(text.status, 415, "a body that is not JSON is 415");
          const noRole = await request(`${base}/api/v1/attention/${id}/snooze`, {
            method: "DELETE",
            token,
          });
          j.equal(noRole.status, 400, "unsnooze without a role is 400");
          if (any !== undefined) {
            const notFor = ["exec", "pm", "em", "orchestrator", "worker", "reviewer"].find(
              (r) => !any.roles.includes(r)
            );
            if (notFor !== undefined) {
              await bad(
                `/attention/${id}/ack${query}`,
                { role: notFor },
                400,
                `an insight addressed to ${any.roles.join("/")} cannot be acked as ${notFor}`,
                "INSIGHT_NOT_FOR_ROLE"
              );
            }
          }
        }
      );

      await j.step(
        "a read-only server refuses every dashboard write 403 PolicyDenied, audits the refusal under the viewer, and still reads",
        async () => {
          const guard = randomBytes(16).toString("hex");
          const ro = await startHttpSibling(ctx, {
            DASHBOARD_ENABLED: "true",
            EVENTS_AUTH_TOKEN: guard,
            PROJECT_ID: projectId,
            MCP_READ_ONLY: "true",
            CACHE_DIRECTORY: scratchDir("seed-parity-ro-"),
            AUDIT_LOG_PATH: join(scratchDir("seed-parity-ro-audit-"), "mutations.jsonl"),
            HTTP_RATE_LIMIT: "100000",
          });
          closers.push(() => ro.client.close());
          const roApi = (path: string) => request(`${ro.url}/api/v1${path}`, { token: guard });
          const attention = await attentionOf(roApi, "pm", projectId);
          const firstRo = attention[0];
          if (firstRo === undefined)
            throw new Error("a read-only server still reads, yet its digest is empty");
          const id = encodeURIComponent(firstRo.id);
          const query = `?projectId=${encodeURIComponent(projectId)}`;
          const refusals = [
            await request(`${ro.url}/api/v1/attention/${id}/ack${query}`, {
              method: "POST",
              token: guard,
              body: { role: "pm" },
            }),
            await request(`${ro.url}/api/v1/attention/${id}/snooze${query}`, {
              method: "POST",
              token: guard,
              body: { role: "pm", until: new Date(Date.now() + 3_600_000).toISOString() },
            }),
            await request(`${ro.url}/api/v1/attention/${id}/snooze?role=pm`, {
              method: "DELETE",
              token: guard,
            }),
          ];
          for (const res of refusals) {
            j.equal(
              res.status,
              403,
              `a write on a read-only server is 403: ${res.text.slice(0, 160)}`
            );
            j.equal(rec(res.json, "refusal").code, "PolicyDenied", "the code is PolicyDenied");
            j.expect(
              /MCP_READ_ONLY/.test(String(rec(res.json, "refusal").error)),
              "and says which setting to change"
            );
          }
          j.expect(
            (await attentionOf(roApi, "pm", projectId)).some(
              (i) => i.id === decodeURIComponent(id)
            ),
            "nothing was acknowledged"
          );
          const summary = rec((await roApi("/audit/summary")).json, "audit summary");
          const keys = arr(summary.refusals, "refusals").map(
            (r) => `${String(rec(r, "refusal").key)}:${String(rec(r, "refusal").count)}`
          );
          j.expect(
            keys.includes("insights.ack: PolicyDenied:1"),
            `the refused ack is counted: ${JSON.stringify(keys)}`
          );
          j.expect(keys.includes("insights.snooze: PolicyDenied:1"), "so is the refused snooze");
          j.expect(keys.includes("insights.unsnooze: PolicyDenied:1"), "and the refused unsnooze");
          const log = listPage((await roApi("/audit?outcome=error&limit=20")).json, "audit");
          j.expect(
            log.items.some(
              (e) => e.actor === "shared-token" && /^PolicyDenied/.test(String(e.error))
            ),
            "the refusal is in the audit log under the viewer"
          );
        }
      );

      // ---- rate limit --------------------------------------------------------------------
      await j.step(
        `the default limiter (${DEFAULT_RATE_LIMIT} requests per window) answers 429, and nothing else is spared`,
        async () => {
          const limited = await startHttpSibling(ctx, {
            DASHBOARD_ENABLED: "true",
            EVENTS_AUTH_TOKEN: token,
            PROJECT_ID: projectId,
            CACHE_DIRECTORY: scratchDir("seed-parity-rl-"),
            AUDIT_LOG_PATH: join(scratchDir("seed-parity-rl-audit-"), "mutations.jsonl"),
            // The product default, stated so a stray HTTP_RATE_LIMIT in the environment
            // cannot turn this into a different test.
            HTTP_RATE_LIMIT: String(DEFAULT_RATE_LIMIT),
            HTTP_RATE_WINDOW_MS: "60000",
          });
          closers.push(() => limited.client.close());
          // Start-up polling already spent some of the window.
          let firstRefused: number | undefined;
          let refused: Reply | undefined;
          for (let n = 1; n <= DEFAULT_RATE_LIMIT + 20; n++) {
            const res = await request(`${limited.url}/health`);
            if (res.status === 429) {
              firstRefused = n;
              refused = res;
              break;
            }
            j.equal(res.status, 200, `request ${n} is served until the limit`);
          }
          j.expect(
            firstRefused !== undefined,
            `no 429 within ${DEFAULT_RATE_LIMIT + 20} requests: the limiter is off`
          );
          j.expect(
            (firstRefused ?? 0) >= 2 && (firstRefused ?? 0) <= DEFAULT_RATE_LIMIT,
            `the first 429 came at request ${firstRefused}, expected within the ${DEFAULT_RATE_LIMIT} allowed per window`
          );
          j.expect(/too many/i.test(refused?.text ?? ""), "the 429 says why");
          const api429 = await request(`${limited.url}/api/v1/meta`, { token });
          j.equal(api429.status, 429, "an authenticated API call is limited too");
        }
      );
    } finally {
      await j.step("teardown: stop the siblings, remove scratch directories", async () => {
        for (const close of closers.reverse()) await close().catch(() => undefined);
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
        await teardown(ctx, [], [], poolIssues);
      });
    }
  },
});
