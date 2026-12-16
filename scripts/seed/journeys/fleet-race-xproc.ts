import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  act,
  agentRecord,
  arr,
  boardStatusIs,
  dataOf,
  listAll,
  type Outcome,
  outcome,
  registerAgent,
  send,
  str,
  type TaskFixture,
  teardown,
} from "./support";
import {
  makePool,
  poolCheckout,
  startWorker,
  stopWorkers,
  type Worker,
} from "./support-resilience";

const JOURNEY = "fleet-race-xproc";
const PROCESSES = 3;
/** The typed ways a lost race may be refused. */
const LOST_RACE: Record<string, true> = {
  CLAIM_CONFLICT: true,
  NO_TASK_AVAILABLE: true,
  TASK_ALREADY_HELD: true,
  TASK_NOT_CLAIMABLE: true,
};

/**
 * Role: orchestrator of a fleet whose workers run on separate machines. `fleet-claims` races three
 * agents inside ONE server process, where an in-process queue could hide a registry race; here
 * every contender is its own server process with its own cold cache, so the only arbiter is GitHub
 * (invariant 1: one holder per task).
 *
 *  - agents registering from different processes at the same moment are all kept
 *  - rounds 1-2: three processes claim the one task of a pool at once; round 3: all three name
 *    the same issue (direct assignment). Each round has exactly one winner
 *  - the registry, the board and the orphan-claim probe agree on that winner, and after the
 *    winner releases nothing is left holding the task (no stranded claim record)
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "orchestrator",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 150,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    const workers: Worker[] = [];
    const roundLabel = (n: number) => `journey:${JOURNEY}-r${n}-${ctx.runId}`;

    try {
      const fx = await j.step(
        "setup: three server processes register one engineer each at the same moment; three tasks, one per round",
        async () => {
          for (let i = 0; i < PROCESSES; i++) workers.push(await startWorker(ctx));
          const agents = await Promise.all(
            workers.map((w, i) => registerAgent(w.ctx, JOURNEY, `proc-${i + 1}`, "engineer"))
          );
          agentIds.push(...agents.map((a) => a.agentId));
          j.equal(
            new Set(agents.map((a) => a.agentId)).size,
            PROCESSES,
            "three distinct agents were registered"
          );
          const { items } = await listAll(ctx, "agent_manage", {
            action: "list",
            view: "detail",
            limit: 100,
          });
          const registered = new Set(items.map((a) => a.id));
          for (const agent of agents) {
            j.expect(
              registered.has(agent.agentId),
              `${agent.name} registered from its own process is missing from the registry: concurrent registrations lost a write`
            );
          }
          const tasks: TaskFixture[] = [];
          for (const round of [1, 2, 3]) {
            const [task] = await makePool(ctx, JOURNEY, roundLabel(round), [
              { step: `round-${round}`, title: `Race task ${round}: refund notification` },
            ]);
            if (!task) throw new Error(`round ${round}: the task was not created`);
            tasks.push(task);
            issueNumbers.push(task.number);
          }
          return { agents, tasks };
        },
        { critical: true }
      );
      if (!fx) return;
      const { agents, tasks } = fx;

      for (const round of [1, 2, 3]) {
        const task = tasks[round - 1] as TaskFixture;
        const direct = round === 3;
        await j.step(
          `round ${round}: ${PROCESSES} processes claim ${direct ? `issue #${task.number} by number` : "the one task of the pool"} at once: exactly one holder, registry and board agree`,
          async () => {
            const attempts = await Promise.all(
              workers.map(async (w, i) => {
                const agent = agents[i];
                if (!agent) throw new Error("agent missing");
                const args = direct
                  ? {
                      action: "checkout_task",
                      agentId: agent.agentId,
                      projectId,
                      issueNumber: task.number,
                    }
                  : poolCheckout(projectId, roundLabel(round), agent.agentId);
                return { agent, result: outcome(await send(w.ctx, "agent_work", args)) };
              })
            );
            const winners = attempts.filter((a) => a.result.ok);
            j.equal(
              winners.length,
              1,
              `exactly one process may win; winners: ${JSON.stringify(winners.map((w) => w.agent.name))}`
            );
            for (const { agent, result } of attempts) {
              if (result.ok) continue;
              j.expect(
                LOST_RACE[result.code ?? ""] === true,
                `${agent.name}: a lost race is a typed refusal (${Object.keys(LOST_RACE).join(", ")}), got [${result.code}] ${result.message}`
              );
            }
            const won = winners[0];
            if (!won) return;
            const winner = won.agent;
            held.push({ agentId: winner.agentId, taskId: String(task.number) });
            const claim: Outcome = won.result;
            j.equal(
              dataOf(claim, "winning claim").issueNumber,
              task.number,
              "the winner holds the contested task"
            );

            // Registry: one holder.
            const holders: string[] = [];
            for (const agent of agents) {
              const record = await agentRecord(ctx, agent.agentId);
              if (record?.currentTaskId === String(task.number)) holders.push(agent.agentId);
            }
            j.equal(holders, [winner.agentId], "the registry has exactly one holder: the winner");

            // Board: the same holder.
            const board = await boardStatusIs(ctx, projectId, task, "in_progress");
            j.expect(
              typeof board.claimedBy === "string" && board.claimedBy.includes(winner.agentId),
              `the board holder (${String(board.claimedBy)}) must be the registry holder ${winner.agentId}`
            );
            // The orphan probe sees a live holder, not a claim with no owner.
            const probe = outcome(
              await send(ctx, "agent_manage", {
                action: "release_claim",
                taskId: String(task.number),
                projectId,
                dryRun: true,
              })
            );
            j.expect(
              !probe.ok && probe.code === "CLAIM_HELD",
              `a live holder's claim is not an orphan: [${probe.code}] ${probe.message}`
            );

            await act(ctx, "agent_work", {
              action: "release_task",
              agentId: winner.agentId,
              taskId: String(task.number),
              reason: `journey: round ${round} finished`,
            });
            held.length = 0;
            const free = await boardStatusIs(ctx, projectId, task, "unclaimed");
            j.equal(free.claimedBy, undefined, "the release clears the board claim");

            // Nothing stranded: no registry claim record, no board claim, nobody holds it.
            const after = dataOf(
              await act(ctx, "agent_manage", {
                action: "release_claim",
                taskId: String(task.number),
                projectId,
                dryRun: true,
              }),
              "orphan probe after release"
            );
            j.equal(
              arr(after.released, "released").length,
              0,
              `a stranded claim record remains on #${task.number}: ${str(after.message, "message")}`
            );
            for (const agent of agents) {
              const record = await agentRecord(ctx, agent.agentId);
              j.expect(
                record?.currentTaskId === undefined || record.currentTaskId === null,
                `${agent.name} still holds ${String(record?.currentTaskId)} after the round`
              );
            }
          }
        );
      }
    } finally {
      await stopWorkers(workers);
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
