import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { sleep } from "../runtime/util";
import { type AgentRef, need } from "../state";
import {
  type AgentHandle,
  addToProject,
  bodyWithCriteria,
  createIssue,
  ensureLabel,
  listOf,
  ok,
  rec,
  registerAgent,
  type TaskFixture,
  teardown,
  verdict,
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
  budget: { isExhausted: boolean } | null;
}

function swarmEntries(swarm: Json): Map<string, SwarmEntry> {
  const out = new Map<string, SwarmEntry>();
  for (const [i, raw] of listOf(swarm.agents, "agents").entries()) {
    const a = rec(raw, `swarm.agents[${i}]`);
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
            const got = await verdict(ctx, "agent_work", {
              action: "checkout_task",
              agentId: who.agentId,
              projectId,
              labels: [label],
              strategy: "oldest_first",
            });
            j.expect(got.success, `${who.name} could not claim work: ${got.message}`);
            held.push({ agentId: who.agentId, taskId: String(got.data.issueNumber) });
            j.equal(got.data.issueNumber, task.number, `${who.name} claims its own fixture`);
          };
          await claim(stale, staleTask);
          await ok(ctx, "agent_work", {
            action: "heartbeat",
            agentId: stale.agentId,
            status: "working",
            taskId: String(staleTask.number),
            progress: 10,
            progressSummary: "started, then went quiet",
          });
          await claim(fresh, freshTask);
          await ok(ctx, "agent_manage", {
            action: "record_usage",
            agentId: exhausted.agentId,
            tokensUsed: 1_000,
          });
          // The silent agent's last sign of life ages past the threshold.
          await sleep(SILENT_MS);
          await ok(ctx, "agent_work", {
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
        ok(ctx, "agent_work", {
          action: "heartbeat",
          agentId: staged.fresh.agentId,
          status: "working",
          taskId: String(staged.freshTask.number),
          progress: 60,
        });

      const swarmNow = async () =>
        rec(
          await ok(ctx, "agent_manage", {
            action: "get_swarm_status",
            staleAfterMinutes: STALE_MINUTES,
          }),
          "swarm status"
        );

      await j.step(
        "swarm status shows every seed agent with a role and a coherent state",
        async () => {
          const swarm = await swarmNow();
          const entries = swarmEntries(swarm);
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
          j.equal(swarm.working, all.filter((a) => a.status === "working").length, "working count");
          j.equal(swarm.idle, all.filter((a) => a.status === "idle").length, "idle count");
          j.equal(swarm.stale, all.filter((a) => a.isStale).length, "stale count");
        }
      );

      await j.step(
        "the stuck agent is identifiable with its task; the live agent is not flagged",
        async () => {
          await keepLive();
          const entries = swarmEntries(await swarmNow());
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
        const swarm = await swarmNow();
        const spent = swarmEntries(swarm).get(staged.exhausted.agentId);
        j.expect(spent, "the exhausted agent is missing from the swarm status");
        j.equal(spent.budget?.isExhausted, true, "the swarm status flags the exhausted budget");
        j.equal(spent.status, "budget_exhausted", "the exhausted agent's status says so");
        j.expect(
          typeof swarm.exhausted === "number" && swarm.exhausted >= 1,
          `the swarm summary must count exhausted agents (got ${String(swarm.exhausted)})`
        );
        const budget = rec(
          await ok(ctx, "agent_manage", {
            action: "get_budget",
            agentId: staged.exhausted.agentId,
          }),
          "budget"
        );
        j.equal(budget.isExhausted, true, "get_budget agrees with the swarm status");
        const refused = await verdict(ctx, "agent_work", {
          action: "checkout_task",
          agentId: staged.exhausted.agentId,
          projectId,
          reviewQueue: true,
        });
        j.expect(!refused.success, "an exhausted agent was handed work");
        j.expect(
          /budget/i.test(refused.message),
          `the refusal must name the budget so the orchestrator knows what to raise: "${refused.message}"`
        );
      });

      await j.step(
        "reclaim dry run lists exactly the stale claims, and changes nothing",
        async () => {
          await keepLive();
          const entries = swarmEntries(await swarmNow());
          const preview = rec(
            await ok(ctx, "agent_manage", {
              action: "reclaim_stale",
              staleAfterMinutes: STALE_MINUTES,
              dryRun: true,
            }),
            "reclaim dry run"
          );
          j.equal(preview.dryRun, true, "the answer says it was a dry run");
          j.equal(preview.reclaimed, 0, "a dry run reclaims nothing");
          const details = listOf(preview.details, "details").map((d, i) => rec(d, `details[${i}]`));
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

          const after = swarmEntries(await swarmNow());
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
          const probe = rec(
            await ok(ctx, "agent_manage", {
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

          const before = listOf(
            rec(await ok(ctx, "agent_manage", { action: "list" }), "agents").agents,
            "agents"
          ).map((a, i) => rec(a, `agents[${i}]`));
          const preview = rec(
            await ok(ctx, "agent_manage", {
              action: "cleanup_registry",
              staleAfterMinutes: 0.01,
              dryRun: true,
            }),
            "cleanup preview"
          );
          j.equal(preview.dryRun, true, "the answer says it was a dry run");
          // `wouldRemove` is a count; the agents a real sweep would remove are in `removed`.
          const candidates = listOf(preview.removed, "removed").map((c, i) =>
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
          const afterList = listOf(
            rec(await ok(ctx, "agent_manage", { action: "list" }), "agents").agents,
            "agents"
          );
          j.equal(afterList.length, before.length, "a dry run removes nobody from the registry");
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
