import { randomBytes } from "node:crypto";
import type { Json, SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, tagged } from "../runtime/util";
import {
  act,
  arr,
  dataOf,
  entity,
  expectRefusal,
  insightAbout,
  int,
  listAll,
  outcome,
  rec,
  registerAgent,
  send,
  str,
  teardown,
} from "./support";
import { httpJson, startWorker, stopWorkers, type Worker } from "./support-resilience";
import { startHttpSibling } from "./surfaces";

const JOURNEY = "insight-lifecycle";
const HOUR_MS = 3_600_000;
const BUDGET = 10_000;
const SPENT = 8_500;

/**
 * Role: PM / EM / orchestrator working an attention list (invariant 4: insights are role-ranked,
 * bounded, and do not nag). One real insight, `budget_burn_risk` (an agent at 85% of its budget),
 * goes through its whole life on a project of its own:
 *
 *  1. raised for orchestrator, em and the worker itself, not for the PM
 *  2. ack with `ttlHours` hides it for THAT role only, for that long; an expired ack no longer hides
 *     it; the default lifetime is the team policy's
 *  3. snooze / unsnooze / snooze that runs out
 *  4. the dashboard's ack and snooze (HTTP, viewer-authenticated) hide it through the same state and
 *     are audited under the viewer (`audit_query`, `audit_summary` of the dashboard server)
 *  5. the cause is fixed (budget raised): the insight goes away for everyone, acking it is
 *     INSIGHT_NOT_FOUND, and the push stream announces insight.resolved
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 120,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const agentIds: string[] = [];
    const workers: Worker[] = [];
    const closers: Array<() => Promise<void>> = [];
    const token = randomBytes(16).toString("hex");
    const startedAt = new Date().toISOString();
    let dashboard: SeedClient | undefined;
    let insightId = "";

    const digest = (projectId: string, role: string, agentId?: string) =>
      entity(ctx, "insights", {
        action: "list",
        projectId,
        role,
        limit: 50,
        fresh: true,
        types: ["budget_burn_risk"],
        ...(role === "worker" && agentId ? { agentId } : {}),
      });
    const raisedIn = (d: Json, agentId: string) =>
      insightAbout(
        arr(d.items, "items").map((i) => rec(i, "item")),
        "budget_burn_risk",
        agentId
      );
    const visible = async (projectId: string, role: string, agentId: string) =>
      raisedIn(await digest(projectId, role, agentId), agentId) !== undefined;

    try {
      const fx = await j.step(
        "setup: a project of its own, an engineer at 85% of a 10,000-token budget, the dashboard + push server watching the project",
        async () => {
          const created = dataOf(
            await act(ctx, "manage_project", {
              action: "create",
              title: tagged(ctx, "Insight lifecycle fixtures"),
              description: `Fixtures for the insight lifecycle journey, seed ${ctx.runId}`,
            }),
            "manage_project/create"
          );
          const projectId = str(created.id, "project id");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "project",
            id: projectId,
            cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
          });
          await act(ctx, "agent_manage", { action: "setup_fields", projectId });

          const spender = await registerAgent(ctx, JOURNEY, "spender", "engineer", {
            budgetTokens: BUDGET,
          });
          agentIds.push(spender.agentId);
          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: spender.agentId,
            tokensUsed: SPENT,
          });

          const scratch = await startWorker(ctx); // scratch dir owner only: gives the server its own cache + audit paths
          workers.push(scratch);
          const started = await startHttpSibling(ctx, {
            DASHBOARD_ENABLED: "true",
            EVENTS_AUTH_TOKEN: token,
            PROJECT_ID: projectId,
            INSIGHT_PUSH_INTERVAL_MS: "10000",
            INSIGHT_PUSH_MIN_SEVERITY: "low",
            HISTORY_DIGEST_INTERVAL_MS: "0",
            HTTP_RATE_LIMIT: "100000",
            CACHE_DIRECTORY: `${scratch.dir}/dashboard-cache`,
            AUDIT_LOG_PATH: `${scratch.dir}/dashboard-audit.jsonl`,
          });
          dashboard = started.client;
          closers.push(() => started.client.close());

          const first = await pollUntil(
            "budget_burn_risk raised for the orchestrator",
            () => digest(projectId, "orchestrator"),
            (d) => raisedIn(d, spender.agentId) !== undefined,
            { timeoutMs: 60_000, everyMs: 4_000 }
          );
          insightId = str(rec(raisedIn(first, spender.agentId), "insight").id, "insight id");
          return { projectId, spender, base: started.url };
        },
        { critical: true }
      );
      if (!fx) return;
      const { projectId, spender, base } = fx;
      const ackArgs = (role: string, extra: Record<string, unknown> = {}) => ({
        action: "ack",
        projectId,
        insightId,
        role,
        ...extra,
      });

      await j.step(
        "1. the insight is raised for orchestrator, em and the worker itself, and is not the PM's",
        async () => {
          for (const role of ["orchestrator", "em"]) {
            j.expect(await visible(projectId, role, spender.agentId), `${role} must see it`);
          }
          j.expect(
            await visible(projectId, "worker", spender.agentId),
            "the worker's own digest carries it"
          );
          j.expect(!(await visible(projectId, "pm", spender.agentId)), "the PM must not see it");
          await expectRefusal(ctx, "insights", ackArgs("pm"), "INSIGHT_NOT_FOR_ROLE");
        }
      );

      await j.step(
        "2. ack with ttlHours hides it for that role only, for that long; after the ttl it shows again; a long ttl and the policy default are stored as expiry",
        async () => {
          const short = dataOf(
            await act(ctx, "insights", ackArgs("em", { ttlHours: 0.01 })),
            "ack"
          );
          const shortAck = rec(short.ack, "ack");
          const shortMs = Date.parse(str(shortAck.expiresAt, "expiresAt")) - Date.now();
          j.expect(
            shortMs > 0 && shortMs <= 0.01 * HOUR_MS + 5_000,
            `a 0.01h ack expires within about 36 s, expires in ${shortMs} ms`
          );
          j.equal(shortAck.role, "em", "the ack records the role that acknowledged");
          const digestEm = await digest(projectId, "em");
          j.expect(
            raisedIn(digestEm, spender.agentId) === undefined,
            "the em's ack hides it from the em"
          );
          j.expect(
            int(rec(digestEm.suppressed, "suppressed").count, "suppressed.count") >= 1,
            "what the ack hid is counted, not dropped silently"
          );
          j.expect(
            await visible(projectId, "orchestrator", spender.agentId),
            "the em's ack must not hide it from the orchestrator"
          );
          await pollUntil(
            "the expired ack no longer hides the insight",
            () => visible(projectId, "em", spender.agentId),
            (shown) => shown,
            { timeoutMs: 90_000, everyMs: 5_000 }
          );

          const long = rec(
            dataOf(await act(ctx, "insights", ackArgs("em", { ttlHours: 2 })), "ack").ack,
            "ack"
          );
          const longMs = Date.parse(str(long.expiresAt, "expiresAt")) - Date.now();
          j.expect(
            Math.abs(longMs - 2 * HOUR_MS) < 10 * 60_000,
            `a 2h ack expires in about 2h, expires in ${longMs / HOUR_MS}h`
          );
          j.expect(
            !(await visible(projectId, "em", spender.agentId)),
            "the em's long ack hides it"
          );

          const policy = await entity(ctx, "system", { action: "policy" });
          const insightsPolicy = rec(policy.team, "policy.team").insights;
          const configured = (insightsPolicy as Json | undefined)?.ackTtlHours;
          const ackTtl = typeof configured === "number" ? configured : 168;
          const dflt = rec(
            dataOf(
              await act(ctx, "insights", ackArgs("worker", { agentId: spender.agentId })),
              "ack"
            ).ack,
            "ack"
          );
          const dfltMs = Date.parse(str(dflt.expiresAt, "default expiresAt")) - Date.now();
          j.expect(
            Math.abs(dfltMs - ackTtl * HOUR_MS) < 10 * 60_000,
            `an ack without ttlHours lasts the team policy's ${ackTtl}h, lasts ${dfltMs / HOUR_MS}h`
          );
          j.expect(
            !(await visible(projectId, "worker", spender.agentId)),
            "the worker's ack hides it from the worker"
          );
        }
      );

      await j.step(
        "3. snooze hides it for one role until a time; a past time is refused; unsnooze shows it at once; a snooze that runs out shows it again by itself",
        async () => {
          const snoozeArgs = (until: string) => ({
            action: "snooze",
            projectId,
            insightId,
            role: "orchestrator",
            until,
          });
          await expectRefusal(
            ctx,
            "insights",
            snoozeArgs(new Date(Date.now() - 60_000).toISOString()),
            "INVALID_SNOOZE_UNTIL"
          );
          j.expect(
            await visible(projectId, "orchestrator", spender.agentId),
            "a refused snooze hides nothing"
          );
          await act(ctx, "insights", snoozeArgs(new Date(Date.now() + HOUR_MS).toISOString()));
          j.expect(
            !(await visible(projectId, "orchestrator", spender.agentId)),
            "snoozed: hidden from the orchestrator"
          );
          const removed = dataOf(
            await act(ctx, "insights", {
              action: "unsnooze",
              projectId,
              insightId,
              role: "orchestrator",
            }),
            "unsnooze"
          );
          j.equal(removed.removed, true, "unsnooze says it removed a snooze");
          await pollUntil(
            "unsnooze shows the insight again",
            () => visible(projectId, "orchestrator", spender.agentId),
            (shown) => shown,
            { timeoutMs: 30_000, everyMs: 3_000 }
          );
          await act(ctx, "insights", snoozeArgs(new Date(Date.now() + 30_000).toISOString()));
          j.expect(
            !(await visible(projectId, "orchestrator", spender.agentId)),
            "snoozed again: hidden"
          );
          await pollUntil(
            "a snooze that ran out shows the insight again without unsnooze",
            () => visible(projectId, "orchestrator", spender.agentId),
            (shown) => shown,
            { timeoutMs: 90_000, everyMs: 5_000 }
          );
        }
      );

      await j.step(
        "4. the dashboard's POST ack and snooze act on the same state, are refused without the token or for a role the insight is not for, and are audited under the viewer",
        async () => {
          const url = (path: string) =>
            `${base}/api/v1/attention/${encodeURIComponent(insightId)}/${path}?projectId=${encodeURIComponent(projectId)}`;
          const meta = rec((await httpJson(`${base}/api/v1/meta`, { token })).json, "meta");
          const viewer = str(meta.actor, "viewer actor (meta.actor)");

          const anonymous = await httpJson(url("ack"), {
            method: "POST",
            body: { role: "orchestrator", ttlHours: 2 },
          });
          j.equal(anonymous.status, 401, "an unauthenticated ack is refused");
          const wrongRole = await httpJson(url("ack"), {
            method: "POST",
            token,
            body: { role: "pm", ttlHours: 2 },
          });
          j.expect(
            wrongRole.status === 400 &&
              JSON.stringify(wrongRole.json).includes("INSIGHT_NOT_FOR_ROLE"),
            `an ack for a role the insight is not for is a typed 400: ${wrongRole.status} ${wrongRole.text.slice(0, 200)}`
          );
          j.expect(
            await visible(projectId, "orchestrator", spender.agentId),
            "refused requests hide nothing"
          );

          const acked = await httpJson(url("ack"), {
            method: "POST",
            token,
            body: { role: "orchestrator", ttlHours: 2 },
          });
          j.equal(acked.status, 200, `the dashboard ack succeeds: ${acked.text.slice(0, 200)}`);
          j.expect(
            JSON.stringify(acked.json).includes(viewer),
            `the ack is recorded under the viewer ${viewer}: ${acked.text.slice(0, 300)}`
          );
          await pollUntil(
            "the dashboard's ack hides the insight from the orchestrator over MCP",
            () => visible(projectId, "orchestrator", spender.agentId),
            (shown) => !shown,
            { timeoutMs: 30_000, everyMs: 3_000 }
          );

          const until = new Date(Date.now() + HOUR_MS).toISOString();
          const snoozed = await httpJson(url("snooze"), {
            method: "POST",
            token,
            body: { role: "worker", until },
          });
          j.equal(
            snoozed.status,
            200,
            `the dashboard snooze succeeds: ${snoozed.text.slice(0, 200)}`
          );
          const unsnoozed = await httpJson(`${url("snooze")}&role=worker`, {
            method: "DELETE",
            token,
          });
          j.equal(unsnoozed.status, 200, "the dashboard unsnooze succeeds");

          const sibling = dashboard;
          j.expect(sibling, "the dashboard server is gone");
          if (!sibling) return;
          const records = await listAll({ ...ctx, client: sibling }, "system", {
            action: "audit_query",
            actor: viewer,
            tool: "insights",
            view: "detail",
          });
          const actions = records.items.map((r) => String(r.action ?? r.toolAction));
          for (const action of ["ack", "snooze", "unsnooze"]) {
            j.expect(
              actions.includes(action),
              `audit_query must hold the viewer's insights.${action}, holds ${JSON.stringify(actions)}`
            );
          }
          const summary = await entity({ ...ctx, client: sibling }, "system", {
            action: "audit_summary",
            since: startedAt,
          });
          const byActor = arr(summary.byActor, "byActor").map((a) => rec(a, "byActor row"));
          const row = byActor.find((a) => a.key === viewer);
          j.expect(
            row !== undefined && int(row.count, "count") >= 3,
            `audit_summary must count at least the viewer's 3 writes, byActor = ${JSON.stringify(byActor)}`
          );
          j.expect(
            arr(summary.byTool, "byTool").some((t) => rec(t, "byTool row").key === "insights"),
            "audit_summary counts the insights tool"
          );
          const refused = arr(summary.refusals, "refusals").concat(arr(summary.errors, "errors"));
          j.expect(
            JSON.stringify(refused).includes("INSIGHT_NOT_FOR_ROLE"),
            `the refused ack is visible in the audit summary: ${JSON.stringify(refused)}`
          );
        }
      );

      await j.step(
        "5. fixing the cause resolves it for every role (acked, snoozed or not), acking it is INSIGHT_NOT_FOUND, and the push stream announces insight.resolved",
        async () => {
          const sibling = dashboard;
          j.expect(sibling, "the push server is gone");
          if (!sibling) return;
          const events = (kind: string) =>
            send({ ...ctx, client: sibling }, "manage_events", {
              action: "get_recent",
              kind,
              view: "detail",
              limit: 100,
            });
          const raised = await pollUntil(
            "the push stream announced insight.raised",
            async () => JSON.stringify((await events("insight.raised")).body),
            (text) => text.includes(insightId),
            { timeoutMs: 60_000, everyMs: 5_000 }
          );
          j.expect(raised.includes(insightId), "insight.raised names the insight");

          await act(ctx, "agent_manage", {
            action: "set_budget",
            agentId: spender.agentId,
            totalTokens: 1_000_000,
          });
          for (const role of ["orchestrator", "em", "worker"]) {
            await pollUntil(
              `the insight resolves for ${role}`,
              () => visible(projectId, role, spender.agentId),
              (shown) => !shown,
              { timeoutMs: 45_000, everyMs: 4_000 }
            );
          }
          const gone = outcome(await send(ctx, "insights", ackArgs("orchestrator")));
          j.expect(
            !gone.ok && gone.code === "INSIGHT_NOT_FOUND",
            `acking a resolved insight is INSIGHT_NOT_FOUND, got [${gone.code}]`
          );
          const resolved = await pollUntil(
            "the push stream announced insight.resolved",
            async () => JSON.stringify((await events("insight.resolved")).body),
            (text) => text.includes(insightId),
            { timeoutMs: 90_000, everyMs: 5_000 }
          );
          j.expect(resolved.includes(insightId), "insight.resolved names the insight");
        }
      );
    } finally {
      for (const close of closers) await close().catch(() => undefined);
      await stopWorkers(workers);
      await teardown(ctx, [], agentIds, []);
    }
  },
});
