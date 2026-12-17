import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { STALE_LIMIT_MINUTES } from "../runtime/policy";
import { pollUntil, sleep } from "../runtime/util";
import { need } from "../state";
import {
  act,
  agentRecord,
  arr,
  boardState,
  boardStatusIs,
  checkNextActions,
  dataOf,
  expectCode,
  guardTeamPolicy,
  outcome,
  rec,
  registerAgent,
  send,
  setPolicy,
  str,
  teardown,
} from "./support";
import {
  beat,
  makePool,
  poolCheckout,
  startWorker,
  stopWorkers,
  WORKER_PRESET_TOOLS,
  type Worker,
} from "./support-resilience";

const JOURNEY = "crash-resume";
/** Engineers count as silent past this while the override is in force (the sweep judges the exact silence). */
const LIMIT_MINUTES = STALE_LIMIT_MINUTES;
const SILENT_MS = 20_000;
const BUDGET_TOKENS = 50_000;
const SPENT_TOKENS = 1_234;

/**
 * Role: a coding agent whose process dies mid-task (invariant 1: a crash or lost context must be
 * resumable from GitHub state alone). Worker processes are separate server processes with their own
 * empty caches, standing in for separate machines; the seed's main process plays the orchestrator.
 *
 *  A. kill -9 mid-claim, cold start: the new process finds the agent, its claim and budget by NAME
 *  B. the dead worker still looks alive, so its identity cannot be taken: AGENT_KEY_IN_USE with a way out
 *  C. once it has been silent past the stale limit the restarted worker resumes the SAME identity
 *     (resumed:true, same id, budget and claim kept) and a second live process is refused again
 *  D. a worker that never comes back: reclaim frees its claim, keeps its budget, another agent takes it
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "worker",
  // Kills and restarts the server process: only a spawned (stdio) server can be crashed.
  stdioOnly: true,
  // Lowers the team's engineer stale limit while it runs.
  serial: true,
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 150,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const labelA = `journey:${JOURNEY}-resume-${ctx.runId}`;
    const labelB = `journey:${JOURNEY}-doomed-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    const workers: Worker[] = [];

    const register = (w: Worker, name: string) =>
      send(w.ctx, "agent_work", {
        action: "register",
        name,
        role: "engineer",
        runtime: "claude-code",
        capabilities: ["typescript", "testing"],
        budgetTokens: BUDGET_TOKENS,
      });

    // The guard comes first: every change of the stale limit below is recorded in the manifest
    // before it is sent and put back in the end (or by cleanup after a kill).
    const guard = await j.step(
      "setup: the team policy in force, guarded",
      () => guardTeamPolicy(ctx, JOURNEY),
      { critical: true }
    );
    if (!guard) return;

    try {
      const fx = await j.step(
        "setup: a task for the worker that will crash, one for the worker that never returns, worker process 1 holds task A with a spent budget",
        async () => {
          const [a] = await makePool(ctx, JOURNEY, labelA, [
            { step: "task-a", title: "Resume task: refund reconciliation" },
          ]);
          const [b] = await makePool(ctx, JOURNEY, labelB, [
            { step: "task-b", title: "Reclaim task: refund export" },
          ]);
          if (!a || !b) throw new Error("the fixtures were not created");
          issueNumbers.push(a.number, b.number);

          const w1 = await startWorker(ctx);
          workers.push(w1);
          const agent = await registerAgent(w1.ctx, JOURNEY, "resumable", "engineer", {
            budgetTokens: BUDGET_TOKENS,
          });
          agentIds.push(agent.agentId);
          const claim = dataOf(
            await act(w1.ctx, "agent_work", poolCheckout(projectId, labelA, agent.agentId)),
            "checkout"
          );
          j.equal(claim.issueNumber, a.number, "the worker claims task A");
          held.push({ agentId: agent.agentId, taskId: String(a.number) });
          await beat(w1.ctx, agent.agentId, String(a.number), 30);
          // The spend is reported from outside the worker (the fleet's meter), as it would be after a crash.
          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: agent.agentId,
            tokensUsed: SPENT_TOKENS,
          });
          const board = await boardStatusIs(ctx, projectId, a, "in_progress");
          j.expect(
            typeof board.claimedBy === "string" && board.claimedBy.includes(agent.agentId),
            `the board names the holder: ${String(board.claimedBy)}`
          );
          return { a, b, agent, w1 };
        },
        { critical: true }
      );
      if (!fx) return;
      const { a, b, agent, w1 } = fx;

      // ---- A: kill -9, cold start -------------------------------------------------------
      await j.step(
        "A. kill -9 mid-claim, cold process: get_my_state BY NAME returns the same agent, its task and its spent budget from GitHub alone",
        async () => {
          await w1.client.kill();
          await w1.client.restart();
          // get_my_state answers an ActionOutcome: the state is its `data`.
          const state = dataOf(
            await act(w1.ctx, "agent_work", { action: "get_my_state", name: agent.name })
          );
          const found = rec(state.agent, "state.agent");
          j.equal(found.id, agent.agentId, "the name resolves to the same agent id");
          const task = rec(state.task, "state.task (the claim is still held)");
          j.equal(task.issueNumber, a.number, "the held task survives the crash");
          const budget = rec(state.budget, "state.budget");
          j.equal(budget.totalTokens, BUDGET_TOKENS, "the budget survives the crash");
          j.expect(
            typeof budget.usedTokens === "number" && budget.usedTokens >= SPENT_TOKENS,
            `the spend survives the crash: ${String(budget.usedTokens)} used, expected at least ${SPENT_TOKENS}`
          );
          const byId = dataOf(
            await act(w1.ctx, "agent_work", { action: "get_my_state", agentId: agent.agentId })
          );
          j.equal(
            rec(byId.task, "task by id").issueNumber,
            a.number,
            "by id gives the same answer"
          );
          const both = outcome(
            await send(w1.ctx, "agent_work", {
              action: "get_my_state",
              name: agent.name,
              agentId: agent.agentId,
            })
          );
          j.expect(
            !both.ok && both.code === "AGENT_REF_INVALID",
            `exactly one of agentId and name: ${JSON.stringify([both.ok, both.code])}`
          );
        }
      );

      // ---- B: the dead worker still looks alive -------------------------------------------
      await j.step(
        "B. the dead worker's heartbeat is fresh, so its identity is not up for grabs: register is refused AGENT_KEY_IN_USE with next calls a worker can send",
        async () => {
          const refused = expectCode(await register(w1, agent.name), "AGENT_KEY_IN_USE");
          j.expect(
            refused.nextActions.length > 0,
            "the refusal must carry a way forward (nextActions)"
          );
          for (const na of refused.nextActions) {
            j.expect(
              WORKER_PRESET_TOOLS.includes(na.tool),
              `${na.tool}.${String(na.args.action)} is outside the worker preset`
            );
          }
          const byName = refused.nextActions.find(
            (na) => na.args.action === "get_my_state" && na.args.name === agent.name
          );
          j.expect(
            byName !== undefined,
            `AGENT_KEY_IN_USE must recommend get_my_state by name, recommends ${JSON.stringify(refused.nextActions.map((n) => n.args))}`
          );
          await checkNextActions(ctx, refused.nextActions, "AGENT_KEY_IN_USE");
          const record = await agentRecord(ctx, agent.agentId);
          j.equal(
            record?.currentTaskId,
            String(a.number),
            "a refused registration must not disturb the held claim"
          );
        }
      );

      // ---- C: resume --------------------------------------------------------------------
      await j.step(
        "C. silent past the stale limit, the restarted worker registers again and RESUMES: resumed:true, same id, budget and claim kept",
        async () => {
          await setPolicy(ctx, guard, { stale: { perRole: { engineer: LIMIT_MINUTES } } });
          const registered = await pollUntil(
            "register stops being refused once the old process is silent past the limit",
            async () => outcome(await register(w1, agent.name)),
            (o) => o.ok || o.code !== "AGENT_KEY_IN_USE",
            { timeoutMs: 120_000, everyMs: 8_000, initialDelayMs: SILENT_MS }
          );
          j.expect(
            registered.ok,
            `the restarted worker must be able to take its identity back: [${registered.code}] ${registered.message}`
          );
          j.equal(registered.state?.resumed, true, "the response says resumed");
          const record = dataOf(registered, "resumed agent");
          j.equal(record.id, agent.agentId, "the same agent id, not a new agent");
          j.equal(record.currentTaskId, String(a.number), "the claim is kept");
          const budget = rec(record.budget, "resumed budget");
          j.equal(budget.totalTokens, BUDGET_TOKENS, "the budget limit is kept");
          const view = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: agent.agentId }),
            "budget after resume"
          );
          j.expect(
            typeof view.usedTokens === "number" && view.usedTokens >= SPENT_TOKENS,
            `re-registering must not reset the spend: ${String(view.usedTokens)} used`
          );
          j.expect(
            registered.nextActions.some((na) => na.args.action === "get_my_state"),
            "a resumed agent is pointed at get_my_state before it claims anything"
          );
          // Back to the real limit: the resumed worker is live again.
          await guard.restore(ctx.client);
          await beat(w1.ctx, agent.agentId, String(a.number), 60);
        }
      );

      await j.step(
        "C. a second live process using the same name is refused AGENT_KEY_IN_USE; it can still read the agent by name",
        async () => {
          const w2 = await startWorker(ctx);
          workers.push(w2);
          expectCode(await register(w2, agent.name), "AGENT_KEY_IN_USE");
          const state = dataOf(
            await act(w2.ctx, "agent_work", { action: "get_my_state", name: agent.name })
          );
          j.equal(rec(state.agent, "agent").id, agent.agentId, "by name finds the one agent");
          const all = await agentRecord(ctx, agent.agentId);
          j.expect(all !== undefined, "the agent is still registered once");
        }
      );

      await j.step(
        "C. the resumed worker carries on with the same claim (heartbeat accepted, board holder unchanged) and releases it cleanly",
        async () => {
          await beat(w1.ctx, agent.agentId, String(a.number), 80);
          const board = await boardState(ctx, projectId, a);
          j.expect(
            typeof board.claimedBy === "string" && board.claimedBy.includes(agent.agentId),
            `the board holder is unchanged: ${String(board.claimedBy)}`
          );
          await act(w1.ctx, "agent_work", {
            action: "release_task",
            agentId: agent.agentId,
            taskId: String(a.number),
            reason: "journey: resume proven",
          });
          held.length = 0;
          const free = await boardStatusIs(ctx, projectId, a, "unclaimed");
          j.equal(free.claimedBy, undefined, "the release clears the board claim");
          const record = await agentRecord(ctx, agent.agentId);
          j.expect(
            record?.currentTaskId === undefined || record.currentTaskId === null,
            "the registry holds nothing after the release"
          );
        }
      );

      // ---- D: reclaim a stranded claim ----------------------------------------------------
      const doomed = await j.step(
        "D. fixture: a worker on its own process claims task B, spends tokens, and is killed for good",
        async () => {
          const w3 = await startWorker(ctx);
          workers.push(w3);
          const victim = await registerAgent(w3.ctx, JOURNEY, "doomed", "engineer", {
            budgetTokens: 20_000,
          });
          agentIds.push(victim.agentId);
          const claim = dataOf(
            await act(w3.ctx, "agent_work", poolCheckout(projectId, labelB, victim.agentId)),
            "doomed checkout"
          );
          j.equal(claim.issueNumber, b.number, "the doomed worker claims task B");
          held.push({ agentId: victim.agentId, taskId: String(b.number) });
          await beat(w3.ctx, victim.agentId, String(b.number), 10);
          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: victim.agentId,
            tokensUsed: 777,
          });
          await boardStatusIs(ctx, projectId, b, "in_progress");
          await w3.client.kill();
          return victim;
        }
      );
      j.expect(doomed, "the doomed worker was not set up");
      if (!doomed) return;

      await j.step(
        "D. reclaim_stale (scoped to this agent by name) previews, then frees the stranded claim: board unclaimed, registry released, budget kept",
        async () => {
          await setPolicy(ctx, guard, { stale: { perRole: { engineer: LIMIT_MINUTES } } });
          await sleep(SILENT_MS);
          const scope = { namePattern: doomed.name };
          const preview = dataOf(
            await act(ctx, "agent_manage", { action: "reclaim_stale", ...scope, dryRun: true }),
            "reclaim preview"
          );
          const listed = arr(preview.details, "details").map((d) => rec(d, "detail"));
          j.expect(
            listed.some((d) => d.agentId === doomed.agentId && d.taskId === String(b.number)),
            `the preview must list the dead worker's claim on #${b.number}: ${JSON.stringify(listed)}`
          );
          j.equal(
            (await boardState(ctx, projectId, b)).claimedBy !== undefined,
            true,
            "a preview frees nothing"
          );
          await act(ctx, "agent_manage", { action: "reclaim_stale", ...scope });
          held.length = 0;
          const board = await boardStatusIs(ctx, projectId, b, "unclaimed");
          j.equal(board.claimedBy, undefined, "the board claim is gone");
          const record = await agentRecord(ctx, doomed.agentId);
          j.expect(
            record?.currentTaskId === undefined || record.currentTaskId === null,
            "the registry no longer assigns the task to the dead worker"
          );
          const budget = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: doomed.agentId }),
            "budget after reclaim"
          );
          j.equal(budget.totalTokens, 20_000, "the budget limit survives the reclaim");
          j.expect(
            typeof budget.usedTokens === "number" && budget.usedTokens >= 777,
            `the spend survives the reclaim: ${String(budget.usedTokens)}`
          );
          await guard.restore(ctx.client);
        }
      );

      await j.step(
        "D. a different agent takes the freed task at once, and nothing is left holding it afterwards (no stranded claim)",
        async () => {
          const rescuer = await registerAgent(ctx, JOURNEY, "rescuer", "engineer");
          agentIds.push(rescuer.agentId);
          const claim = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, labelB, rescuer.agentId)),
            "rescuer checkout"
          );
          j.equal(claim.issueNumber, b.number, "the freed task is back in the pool");
          held.push({ agentId: rescuer.agentId, taskId: String(b.number) });
          const heldNow = outcome(
            await send(ctx, "agent_manage", {
              action: "release_claim",
              taskId: String(b.number),
              projectId,
              dryRun: true,
            })
          );
          j.expect(
            !heldNow.ok && heldNow.code === "CLAIM_HELD",
            `registry and board agree the rescuer holds it: [${heldNow.code}]`
          );
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: rescuer.agentId,
            taskId: String(b.number),
            reason: "journey: recovery proven",
          });
          held.length = 0;
          const nothing = dataOf(
            await act(ctx, "agent_manage", {
              action: "release_claim",
              taskId: String(b.number),
              projectId,
              dryRun: true,
            }),
            "release_claim preview"
          );
          j.equal(
            arr(nothing.released, "released").length,
            0,
            `no claim record may remain on #${b.number}: ${str(nothing.message, "message")}`
          );
        }
      );
    } finally {
      await guard.restore(ctx.client);
      await stopWorkers(workers);
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
