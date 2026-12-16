import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { sleep } from "../runtime/util";
import { type AgentRef, need } from "../state";
import { num } from "./read-helpers";
import {
  type AgentHandle,
  act,
  addToProject,
  arr,
  bodyWithCriteria,
  checkNextActions,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
  expectRefusal,
  listAll,
  listPage,
  parseNextActions,
  rec,
  registerAgent,
  type TaskFixture,
  teardown,
} from "./support";

const JOURNEY = "orchestrator-fleet";
/** Minutes of silence after which a working agent counts as stale (12 s). */
const STALE_MINUTES = 0.2;
const SILENT_MS = 14_000;

interface Staged {
  stale: AgentHandle;
  fresh: AgentHandle;
  exhausted: AgentHandle;
  staleTask: TaskFixture;
  freshTask: TaskFixture;
}

interface SwarmEntry {
  id: string;
  name: string;
  role: string;
  status: string;
  currentTask: { id: string; title?: string } | null;
  heartbeatAge: string;
  isStale: boolean;
  health: string;
  budget: { isExhausted: boolean } | null;
}

function swarmEntries(agents: Json[]): Map<string, SwarmEntry> {
  const out = new Map<string, SwarmEntry>();
  for (const [i, a] of agents.entries()) {
    rec(a, `swarm.agents[${i}]`);
    const task = isRecord(a.currentTask) ? a.currentTask : null;
    const budget = isRecord(a.budget) ? a.budget : null;
    const id = String(a.id);
    out.set(id, {
      id,
      name: String(a.name),
      role: String(a.role),
      status: String(a.status),
      currentTask: task
        ? { id: String(task.id), title: typeof task.title === "string" ? task.title : undefined }
        : null,
      heartbeatAge: String(a.heartbeatAge),
      isStale: a.isStale === true,
      health: String(a.health),
      budget: budget ? { isExhausted: budget.isExhausted === true } : null,
    });
  }
  return out;
}

const STATUSES = ["idle", "working", "blocked", "needs_review", "offline", "budget_exhausted"];

/**
 * Role: orchestrator (the human or AI assistant driving the swarm). It needs
 * to tell at a glance who is alive, who is stuck and on what, who is out of
 * budget, and it must be able to preview a sweep before running it without
 * the preview lying or the sweep destroying live work.
 *
 * The registry is repo-wide, so the staged cases use this journey's own agents
 * (a silent one, a live one, an exhausted one); the seed's own fleet
 * (agents.*) is checked for presence and internal consistency only.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "orchestrator",
  needsDomains: ["labels-milestones", "project", "agents"],
  // Asserts an exact fleet-wide stale and swarm listing: other lanes' agents would pollute it.
  serial: true,
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const seedFleet: AgentRef[] = [
      need(ctx.shared, "agents.pm"),
      need(ctx.shared, "agents.engineerA"),
      need(ctx.shared, "agents.engineerB"),
      need(ctx.shared, "agents.reviewer"),
    ];
    const projectId = need(ctx.shared, "project.id");
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    try {
      const staged = await j.step(
        "setup: one agent goes silent on a task, one stays live, one runs out of budget",
        async (): Promise<Staged> => {
          const label = `journey:${JOURNEY}-${ctx.runId}`;
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          const stale = await registerAgent(ctx, JOURNEY, "silent", "engineer");
          const fresh = await registerAgent(ctx, JOURNEY, "live", "engineer");
          const exhausted = await registerAgent(ctx, JOURNEY, "spent", "reviewer", {
            budgetTokens: 1_000,
          });
          agentIds.push(stale.agentId, fresh.agentId, exhausted.agentId);

          const mk = (step: string, title: string) =>
            createIssue(ctx, JOURNEY, step, title, bodyWithCriteria("Fleet journey fixture."), [
              label,
            ]);
          const a = await mk("silent-task", "Journey task: refund webhook retries");
          const b = await mk("live-task", "Journey task: refund status polling");
          issueNumbers.push(a.number, b.number);
          const [staleTask, freshTask] = await addToProject(ctx, JOURNEY, [a, b]);
          j.expect(staleTask && freshTask, "fixtures were not added to the project");

          const claim = async (who: AgentHandle, task: TaskFixture) => {
            const got = dataOf(
              await act(ctx, "agent_work", {
                action: "checkout_task",
                agentId: who.agentId,
                projectId,
                labels: [label],
                strategy: "oldest_first",
              }),
              `${who.name} checkout`
            );
            held.push({ agentId: who.agentId, taskId: String(got.issueNumber) });
            j.equal(got.issueNumber, task.number, `${who.name} claims its own fixture`);
          };
          await claim(stale, staleTask);
          await act(ctx, "agent_work", {
            action: "heartbeat",
            agentId: stale.agentId,
            status: "working",
            taskId: String(staleTask.number),
            progress: 10,
            progressSummary: "started, then went quiet",
          });
          await claim(fresh, freshTask);
          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: exhausted.agentId,
            tokensUsed: 1_000,
          });
          // The silent agent's last sign of life ages past the threshold.
          await sleep(SILENT_MS);
          await act(ctx, "agent_work", {
            action: "heartbeat",
            agentId: fresh.agentId,
            status: "working",
            taskId: String(freshTask.number),
            progress: 60,
          });
          return { stale, fresh, exhausted, staleTask, freshTask };
        }
      );
      j.expect(staged, "setup failed; the fleet cannot be inspected");

      // The live agent keeps beating while the journey inspects the fleet: the
      // steps below take longer than the 12 s stale window, so a single
      // heartbeat at setup would make a genuinely live agent look silent.
      const keepLive = () =>
        act(ctx, "agent_work", {
          action: "heartbeat",
          agentId: staged.fresh.agentId,
          status: "working",
          taskId: String(staged.freshTask.number),
          progress: 60,
        });

      /** Fleet totals plus every agent, walked across pages (detail view carries budget and task). */
      const swarmNow = async () => {
        const agents: Json[] = [];
        let totals: Json | undefined;
        let cursor: string | undefined;
        for (let pages = 0; pages < 20; pages++) {
          const data = dataOf(
            await act(ctx, "agent_manage", {
              action: "get_swarm_status",
              staleAfterMinutes: STALE_MINUTES,
              view: "detail",
              limit: 100,
              ...(cursor ? { cursor } : {}),
            }),
            "swarm status"
          );
          totals = data;
          const page = listPage(data.agents, "swarm agents");
          agents.push(...page.items);
          if (!page.hasMore) break;
          if (page.nextCursor === undefined)
            throw new Error("swarm agents: hasMore without a cursor");
          cursor = page.nextCursor;
        }
        return { swarm: rec(totals, "swarm totals"), agents };
      };

      await j.step(
        "swarm status shows every seed agent with a role and a coherent state",
        async () => {
          const { swarm, agents } = await swarmNow();
          const entries = swarmEntries(agents);
          const wanted: { id: string; name: string; role: string }[] = [
            ...seedFleet.map((a) => ({ id: a.agentId, name: a.name, role: a.role })),
            ...[staged.stale, staged.fresh, staged.exhausted].map((a) => ({
              id: a.agentId,
              name: a.name,
              role: a.role,
            })),
          ];
          for (const want of wanted) {
            const seen = entries.get(want.id);
            j.expect(seen, `agent ${want.name} (${want.id}) is missing from the swarm status`);
            j.equal(seen.role, want.role, `${want.name} is listed under its registered role`);
            j.expect(
              STATUSES.includes(seen.status),
              `${want.name} has an unknown status "${seen.status}"`
            );
            if (seen.status === "idle") {
              j.expect(seen.currentTask === null, `${want.name} is idle yet shows a task`);
            }
            if (seen.status === "working") {
              j.expect(seen.currentTask !== null, `${want.name} is working yet shows no task`);
            }
          }
          const all = [...entries.values()];
          j.equal(swarm.totalAgents, all.length, "totalAgents counts the listed agents");
          // Each agent is in exactly one health state; the totals are those states counted.
          for (const state of ["exhausted", "stale", "blocked", "working", "idle", "offline"]) {
            j.equal(swarm[state], all.filter((a) => a.health === state).length, `${state} count`);
          }
        }
      );

      await j.step(
        "the stuck agent is identifiable with its task; the live agent is not flagged",
        async () => {
          await keepLive();
          const entries = swarmEntries((await swarmNow()).agents);
          const stale = entries.get(staged.stale.agentId);
          const fresh = entries.get(staged.fresh.agentId);
          j.expect(stale && fresh, "staged agents are missing from the swarm status");
          j.equal(stale.status, "working", "the silent agent still claims to be working");
          j.expect(stale.isStale, `the agent silent for ${SILENT_MS / 1000}s is not flagged stale`);
          j.equal(
            stale.currentTask?.id,
            String(staged.staleTask.number),
            "the stale agent is shown with the task it is stuck on"
          );
          j.expect(stale.heartbeatAge !== "never", "the stale agent's last heartbeat age is shown");
          j.expect(!fresh.isStale, "an agent that just heartbeated must not be flagged stale");
          j.equal(
            fresh.currentTask?.id,
            String(staged.freshTask.number),
            "the live agent is shown with its own task"
          );
        }
      );

      await j.step("an agent out of budget is visible, and is refused new work", async () => {
        const { swarm, agents } = await swarmNow();
        const spent = swarmEntries(agents).get(staged.exhausted.agentId);
        j.expect(spent, "the exhausted agent is missing from the swarm status");
        j.equal(spent.budget?.isExhausted, true, "the swarm status flags the exhausted budget");
        j.equal(spent.status, "budget_exhausted", "the exhausted agent's status says so");
        j.expect(
          typeof swarm.exhausted === "number" && swarm.exhausted >= 1,
          `the swarm summary must count exhausted agents (got ${String(swarm.exhausted)})`
        );
        const budget = dataOf(
          await act(ctx, "agent_manage", {
            action: "get_budget",
            agentId: staged.exhausted.agentId,
          }),
          "budget"
        );
        j.equal(budget.isExhausted, true, "get_budget agrees with the swarm status");
        const refused = await expectRefusal(
          ctx,
          "agent_work",
          {
            action: "checkout_task",
            agentId: staged.exhausted.agentId,
            projectId,
            reviewQueue: true,
          },
          "BUDGET_EXHAUSTED"
        );
        j.expect(
          /budget/i.test(refused.message),
          `the refusal must name the budget so the orchestrator knows what to raise: "${refused.message}"`
        );
      });

      await j.step(
        "reclaim dry run lists exactly the stale claims, and changes nothing",
        async () => {
          await keepLive();
          const entries = swarmEntries((await swarmNow()).agents);
          const previewOutcome = await act(ctx, "agent_manage", {
            action: "reclaim_stale",
            staleAfterMinutes: STALE_MINUTES,
            dryRun: true,
          });
          const preview = dataOf(previewOutcome, "reclaim dry run");
          // The real sweep is offered as the next call: valid for the published spec, not run.
          await checkNextActions(ctx, previewOutcome.nextActions, "reclaim_stale dryRun");
          j.equal(preview.dryRun, true, "the answer says it was a dry run");
          j.equal(preview.reclaimed, 0, "a dry run reclaims nothing");
          const details = arr(preview.details, "details").map((d, i) => rec(d, `details[${i}]`));
          const listed = new Map(details.map((d) => [String(d.agentId), String(d.taskId)]));

          j.equal(
            listed.get(staged.stale.agentId),
            String(staged.staleTask.number),
            "the silent agent's task is listed for reclaim"
          );
          j.expect(
            !listed.has(staged.fresh.agentId),
            "the live agent's task is listed for reclaim"
          );
          // Reality check on the seed's own fleet: a claim is listed iff the swarm calls it stale.
          for (const a of [
            ...seedFleet.map((s) => s.agentId),
            staged.stale.agentId,
            staged.fresh.agentId,
          ]) {
            const seen = entries.get(a);
            if (!seen?.currentTask || seen.status !== "working") continue;
            j.equal(
              listed.has(a),
              seen.isStale,
              `${seen.name}: reclaim preview and swarm status disagree about staleness`
            );
          }

          const after = swarmEntries((await swarmNow()).agents);
          j.equal(
            after.get(staged.stale.agentId)?.currentTask?.id,
            String(staged.staleTask.number),
            "the dry run must leave the silent agent's claim in place"
          );
          j.equal(
            after.get(staged.stale.agentId)?.status,
            "working",
            "the dry run changes no status"
          );
        }
      );

      await j.step(
        "registry cleanup preview never lists a claim holder or an exhausted agent",
        async () => {
          // Safety probe first: with a threshold nothing can reach, a dry-run
          // that is honoured says so. If it is not honoured, the real call below
          // would delete agents, so it is not made.
          const probe = dataOf(
            await act(ctx, "agent_manage", {
              action: "cleanup_registry",
              staleAfterMinutes: 10_000_000,
              dryRun: true,
            }),
            "cleanup probe"
          );
          j.equal(
            probe.dryRun,
            true,
            "cleanup_registry must honour dryRun (it answered as a live sweep)"
          );

          const before = (
            await listAll(ctx, "agent_manage", { action: "list", view: "detail", limit: 100 })
          ).items;
          const preview = dataOf(
            await act(ctx, "agent_manage", {
              action: "cleanup_registry",
              staleAfterMinutes: 0.01,
              dryRun: true,
            }),
            "cleanup preview"
          );
          j.equal(preview.dryRun, true, "the answer says it was a dry run");
          // `wouldRemove` is a count; the agents a real sweep would remove are in `removed`.
          const candidates = arr(preview.removed, "removed").map((c, i) =>
            rec(c, `candidate[${i}]`)
          );
          const listedIds = new Set(candidates.map((c) => String(c.id)));

          const protectedAgents = before.filter(
            (a) =>
              (a.currentTaskId !== undefined && a.currentTaskId !== null) ||
              a.status === "working" ||
              a.status === "needs_review" ||
              a.status === "budget_exhausted"
          );
          j.expect(
            protectedAgents.some((a) => a.id === staged.stale.agentId) &&
              protectedAgents.some((a) => a.id === staged.exhausted.agentId),
            "the staged claim holder and exhausted agent must count as protected"
          );
          for (const a of protectedAgents) {
            j.expect(
              !listedIds.has(String(a.id)),
              `cleanup would remove ${String(a.name)} (${String(a.status)}, task ${String(a.currentTaskId ?? "none")}), which still holds a claim or is out of budget`
            );
          }
          const afterList = (
            await listAll(ctx, "agent_manage", { action: "list", view: "detail", limit: 100 })
          ).items;
          j.equal(afterList.length, before.length, "a dry run removes nobody from the registry");
        }
      );

      await j.step(
        "needs attention: only agents that need a decision are listed, each with a call to fix it",
        async () => {
          const brief = await entity(ctx, "agent_manage", {
            action: "attention",
            projectId,
            view: "detail",
            limit: 50,
          });
          const swarm = rec(brief.swarm, "attention.swarm");
          const attention = arr(
            rec(swarm.attention, "attention.swarm.attention").items,
            "attention.items"
          ).map((a, i) => rec(a, `attention[${i}]`));
          const reasons = [
            "stale",
            "blocked",
            "budget_warning",
            "budget_exhausted",
            "idle_with_work_available",
          ];
          for (const entry of attention) {
            j.expect(
              reasons.includes(String(entry.reason)),
              `attention reason ${String(entry.reason)} is not a documented one`
            );
            j.expect(
              arr(entry.next, `next of ${String(entry.agentId)}`).length >= 1,
              `${String(entry.agentId)} needs attention but offers no call`
            );
          }
          const spent = attention.filter((a) => a.agentId === staged.exhausted.agentId);
          j.expect(spent.length >= 1, "the out-of-budget agent does not need attention");
          j.expect(
            spent.some((a) => a.reason === "budget_exhausted"),
            `the exhausted agent is listed as ${JSON.stringify(spent.map((a) => a.reason))}, not budget_exhausted`
          );
          for (const entry of attention) {
            if (entry.agentId === staged.fresh.agentId) {
              j.expect(
                entry.reason !== "stale" && entry.reason !== "budget_exhausted",
                `the live agent is flagged ${String(entry.reason)}`
              );
            }
          }
          // Healthy agents are counted, never listed.
          const flagged = new Set(attention.map((a) => String(a.agentId)));
          j.equal(
            num(swarm, "healthy", "attention") + flagged.size,
            num(swarm, "agentsTotal", "attention"),
            "attention: healthy + flagged agents must equal the agents total"
          );
          j.expect(
            typeof rec(swarm.reviewQueue, "reviewQueue").depth === "number",
            "the review queue depth is reported"
          );
          for (const entry of attention.slice(0, 4)) {
            await checkNextActions(
              ctx,
              parseNextActions(entry.next, `next of ${String(entry.agentId)}`),
              `attention ${String(entry.agentId)}`
            );
          }
        }
      );

      await j.step(
        "burn rate: the fleet budget shows the spent agent first, as exhausted",
        async () => {
          const brief = await entity(ctx, "agent_manage", { action: "fleet_budget", projectId });
          const fleet = rec(brief.fleet, "fleet");
          const owners = arr(fleet.owners, "fleet.owners").map((o, i) => rec(o, `owners[${i}]`));
          const spent = owners.find((o) => o.agentId === staged.exhausted.agentId);
          j.expect(spent !== undefined, "the budgeted agent is not an owner in the fleet budget");
          if (!spent) return;
          j.equal(spent.state, "exhausted", "the fully spent budget is exhausted");
          j.equal(spent.usedTokens, 1_000, "usedTokens is what was reported");
          j.equal(spent.totalTokens, 1_000, "totalTokens is the budget set at registration");
          j.equal(spent.usagePercent, 100, "usagePercent of a fully spent budget");
          j.expect(num(fleet, "exhausted", "fleet") >= 1, "the fleet counts the exhausted budget");
          j.expect(
            num(fleet, "usedTokens", "fleet") >= 1_000,
            "fleet usedTokens includes the spent agent"
          );
          const urgency = { exhausted: 0, warning: 1, ok: 2 } as const;
          let last = 0;
          for (const owner of owners) {
            const rank = urgency[String(owner.state) as keyof typeof urgency];
            j.expect(
              rank !== undefined && rank >= last,
              `owners are listed most urgent first; ${String(owner.agentId)} is ${String(owner.state)} after rank ${last}`
            );
            last = rank ?? last;
          }
        }
      );

      await j.step(
        "safe removal: an agent holding a claim, or out of budget, cannot be deregistered",
        async () => {
          const holder = await expectRefusal(
            ctx,
            "agent_manage",
            { action: "deregister", agentId: staged.stale.agentId },
            "AGENT_HOLDS_CLAIM"
          );
          j.expect(
            JSON.stringify(holder.failures).includes(staged.stale.agentId) ||
              holder.message.includes(staged.stale.agentId) ||
              holder.message.includes(String(staged.staleTask.number)),
            `the refusal must name the claim holder or its task: ${holder.message}`
          );
          const spent = await expectRefusal(
            ctx,
            "agent_manage",
            { action: "deregister", agentId: staged.exhausted.agentId },
            "BUDGET_EXHAUSTED"
          );
          j.expect(spent.message.length > 0, "the refusal explains itself");
          // Still registered, still holding.
          const entries = swarmEntries((await swarmNow()).agents);
          j.expect(
            entries.get(staged.stale.agentId)?.currentTask?.id === String(staged.staleTask.number),
            "a refused deregister must leave the claim in place"
          );
          j.expect(
            entries.has(staged.exhausted.agentId),
            "a refused deregister must leave the agent registered"
          );
        }
      );
    } finally {
      await j.step(
        "teardown: release claims, deregister the staged agents, close fixtures",
        async () => {
          await teardown(ctx, held, agentIds, issueNumbers);
        }
      );
    }
  },
});
