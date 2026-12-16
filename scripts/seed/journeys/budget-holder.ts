import { isRecord } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  act,
  agentRecord,
  arr,
  boardState,
  dataOf,
  expectCode,
  expectRefusal,
  insightAbout,
  insightItems,
  outcome,
  registerAgent,
  send,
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

const JOURNEY = "budget-holder";
const LIMIT = 10_000;

/**
 * Role: engineering manager enforcing a token budget (invariant 3: a hard stop actually stops).
 * The agent that hits its limit HOLDS a task, which is the hard case: stopping must not strand the
 * claim, and nothing short of a budget change may bring the agent back.
 *
 *  1. the stop reaches the holder (status, next call release_task, heartbeat notice) without dropping its claim
 *  2. an AI call attributed to it is refused BudgetExhausted before any model runs (an agent with budget is not)
 *  3. release and checkout do not un-exhaust it; re-registering and deregistering do not reset the spend
 *  4. a raised budget does (and `hardStop:false` only warns)
 *  5. spend reported from three processes at once adds up exactly (no lost debit)
 *  6. a worker-preset connection cannot even see set_budget
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "em",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 150,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const holdLabel = `journey:${JOURNEY}-hold-${ctx.runId}`;
    const nextLabel = `journey:${JOURNEY}-next-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    const workers: Worker[] = [];

    const budgetOf = async (agentId: string) =>
      dataOf(await act(ctx, "agent_manage", { action: "get_budget", agentId }), "budget");

    try {
      const fx = await j.step(
        "setup: an engineer with a 10,000-token budget holds task 1; task 2 waits in another pool",
        async () => {
          const [t1] = await makePool(ctx, JOURNEY, holdLabel, [
            { step: "hold", title: "Budget task: refund ledger posting" },
          ]);
          const [t2] = await makePool(ctx, JOURNEY, nextLabel, [
            { step: "next", title: "Budget task: refund webhook" },
          ]);
          if (!t1 || !t2) throw new Error("the fixtures were not created");
          issueNumbers.push(t1.number, t2.number);
          const holder = await registerAgent(ctx, JOURNEY, "holder", "engineer", {
            budgetTokens: LIMIT,
          });
          agentIds.push(holder.agentId);
          const claim = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, holdLabel, holder.agentId)),
            "checkout"
          );
          j.equal(claim.issueNumber, t1.number, "the holder claims task 1");
          held.push({ agentId: holder.agentId, taskId: String(t1.number) });
          await beat(ctx, holder.agentId, String(t1.number), 20);
          return { t1, t2, holder };
        },
        { critical: true }
      );
      if (!fx) return;
      const { t1, t2, holder } = fx;

      await j.step(
        "1. spending to the hard stop while holding a claim: exhausted, told to release_task, claim kept until it does",
        async () => {
          const spent = await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: holder.agentId,
            tokensUsed: LIMIT,
          });
          const view = dataOf(spent, "record_usage");
          j.equal(view.isExhausted, true, "the budget reports exhausted at its limit");
          const stop = spent.nextActions.find(
            (na) => na.tool === "agent_work" && na.args.action === "release_task"
          );
          j.expect(
            stop !== undefined && stop.args.agentId === holder.agentId,
            `the holder is told to hand the task back: ${JSON.stringify(spent.nextActions.map((n) => n.args))}`
          );
          j.expect(
            stop !== undefined && WORKER_PRESET_TOOLS.includes(stop.tool),
            "the stop instruction is inside the worker's own toolbox"
          );
          const record = await agentRecord(ctx, holder.agentId);
          j.equal(record?.status, "budget_exhausted", "the registry shows budget_exhausted");
          j.equal(
            record?.currentTaskId,
            String(t1.number),
            "the stop does not drop the claim behind the agent's back"
          );
          const hb = await send(ctx, "agent_work", {
            action: "heartbeat",
            agentId: holder.agentId,
            status: "working",
            taskId: String(t1.number),
            progress: 60,
          });
          j.expect(
            !hb.isError && JSON.stringify(hb.body).includes("release_task"),
            `the next heartbeat must carry the stop notice naming release_task: ${JSON.stringify(hb.body).slice(0, 300)}`
          );
          const claimed = await boardState(ctx, projectId, t1);
          j.expect(
            typeof claimed.claimedBy === "string" && claimed.claimedBy.includes(holder.agentId),
            "the board still names the holder until it releases"
          );
        }
      );

      await j.step(
        "2. an AI call attributed to the exhausted agent is refused BudgetExhausted before any model runs; an agent with budget is not refused",
        async () => {
          const call = (agentId: string) =>
            send(ctx, "ai_analyze", {
              action: "suggest_labels",
              agentId,
              issueTitle: "Refund webhook retries forever",
            });
          const refused = await call(holder.agentId);
          j.expect(
            refused.isError && refused.code === "BudgetExhausted",
            `expected the BudgetExhausted gate, got isError=${refused.isError} [${refused.code}] ${refused.message.slice(0, 200)}`
          );
          j.expect(
            /before any AI request/i.test(refused.message) && /set_budget/.test(refused.message),
            `the refusal must say nothing ran and name set_budget: "${refused.message}"`
          );
          const spare = await registerAgent(ctx, JOURNEY, "spare", "engineer", {
            budgetTokens: 1_000_000,
          });
          agentIds.push(spare.agentId);
          const ok = await call(spare.agentId);
          j.expect(
            ok.code !== "BudgetExhausted",
            "an agent with budget left must not be stopped by the gate"
          );
        }
      );

      await j.step(
        "3. release and checkout do not un-exhaust the agent; the refusal names set_budget; the task stays in the pool",
        async () => {
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: holder.agentId,
            taskId: String(t1.number),
            reason: "journey: budget exhausted",
          });
          held.length = 0;
          j.equal(
            (await agentRecord(ctx, holder.agentId))?.status,
            "budget_exhausted",
            "releasing the task leaves the agent exhausted, not idle"
          );
          const refused = await expectRefusal(
            ctx,
            "agent_work",
            poolCheckout(projectId, nextLabel, holder.agentId),
            "BUDGET_EXHAUSTED"
          );
          j.expect(
            /set_budget/.test(refused.message),
            `the refusal must name the fix: "${refused.message}"`
          );
          j.equal(
            (await agentRecord(ctx, holder.agentId))?.status,
            "budget_exhausted",
            "a refused checkout must not flip the status back to working"
          );
          j.equal((await budgetOf(holder.agentId)).isExhausted, true, "still exhausted");
          const board = await boardState(ctx, projectId, t2);
          j.equal(board.claimedBy, undefined, "the refused agent claimed nothing");
        }
      );

      await j.step(
        "3. re-registering resumes the exhausted agent with its spend; deregistering it is refused (a fresh registration must not start with a clean budget)",
        async () => {
          const again = await act(ctx, "agent_work", {
            action: "register",
            name: holder.name,
            role: "engineer",
            runtime: "claude-code",
            capabilities: ["typescript", "testing"],
            budgetTokens: LIMIT,
          });
          j.equal(again.state?.resumed, true, "the same identity is resumed");
          j.equal(dataOf(again, "resumed").id, holder.agentId, "same agent id");
          const view = await budgetOf(holder.agentId);
          j.expect(
            typeof view.usedTokens === "number" && view.usedTokens >= LIMIT,
            `the spend is not reset by re-registering: ${String(view.usedTokens)}`
          );
          j.equal(view.isExhausted, true, "still exhausted after re-registering");
          await expectRefusal(
            ctx,
            "agent_work",
            poolCheckout(projectId, nextLabel, holder.agentId),
            "BUDGET_EXHAUSTED"
          );
          const removal = outcome(
            await send(ctx, "agent_manage", { action: "deregister", agentId: holder.agentId })
          );
          j.expect(
            !removal.ok && removal.code === "BUDGET_EXHAUSTED",
            `deregistering an exhausted agent must be refused: [${removal.code}] ${removal.message}`
          );
          j.expect(
            (await agentRecord(ctx, holder.agentId)) !== undefined,
            "the exhausted agent is still registered"
          );
        }
      );

      await j.step(
        "3. the exhaustion is raised to the people who can fix it, naming the agent (budget_exhausted, with the set_budget call)",
        async () => {
          const items = await insightItems(ctx, projectId, {
            role: "orchestrator",
            types: ["budget_exhausted"],
          });
          const hit = insightAbout(items, "budget_exhausted", holder.agentId);
          j.expect(hit, `budget_exhausted must be raised for ${holder.agentId}`);
          if (!hit) return;
          const calls = arr(hit.next, "next").flatMap((n) =>
            isRecord(n) && isRecord(n.args) ? [String(n.args.action)] : []
          );
          j.expect(
            calls.includes("set_budget"),
            `the insight must carry the fix (set_budget), carries ${JSON.stringify(calls)}`
          );
        }
      );

      await j.step(
        "4. only a budget change clears it: set_budget lifts the stop, the agent is idle and can claim again; hardStop:false only warns",
        async () => {
          const raised = dataOf(
            await act(ctx, "agent_manage", {
              action: "set_budget",
              agentId: holder.agentId,
              totalTokens: 100_000,
            }),
            "set_budget"
          );
          j.equal(raised.isExhausted, false, "raising the budget lifts the stop");
          j.equal(
            (await agentRecord(ctx, holder.agentId))?.status,
            "idle",
            "the agent is idle again"
          );
          const claim = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, nextLabel, holder.agentId)),
            "checkout after raise"
          );
          j.equal(claim.issueNumber, t2.number, "it can claim again");
          held.push({ agentId: holder.agentId, taskId: String(t2.number) });
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: holder.agentId,
            taskId: String(t2.number),
            reason: "journey: budget raised",
          });
          held.length = 0;

          // Soft limit: the same spend over a limit that does not stop.
          const soft = dataOf(
            await act(ctx, "agent_manage", {
              action: "set_budget",
              agentId: holder.agentId,
              totalTokens: 5_000,
              hardStop: false,
            }),
            "soft budget"
          );
          j.equal(
            soft.isExhausted,
            false,
            "without a hard stop an overspent budget does not stop work"
          );
          j.equal(soft.isWarning, true, "it warns instead");
          await act(ctx, "agent_manage", {
            action: "set_budget",
            agentId: holder.agentId,
            totalTokens: 100_000,
            hardStop: true,
          });
        }
      );

      await j.step(
        "5. spend reported from three server processes at once adds up exactly: no debit is lost",
        async () => {
          const meter = await registerAgent(ctx, JOURNEY, "meter", "engineer", {
            budgetTokens: 100_000,
          });
          agentIds.push(meter.agentId);
          workers.push(await startWorker(ctx), await startWorker(ctx));
          const contexts = [ctx, ...workers.map((w) => w.ctx)];
          const results = await Promise.all(
            contexts.flatMap((c) =>
              [1, 2].map(async () =>
                outcome(
                  await send(c, "agent_manage", {
                    action: "record_usage",
                    agentId: meter.agentId,
                    tokensUsed: 1_000,
                  })
                )
              )
            )
          );
          j.expect(
            results.every((r) => r.ok),
            `every debit is accepted: ${JSON.stringify(results.filter((r) => !r.ok).map((r) => r.code))}`
          );
          j.equal(
            (await budgetOf(meter.agentId)).usedTokens,
            6_000,
            "six debits of 1,000 from three processes add up to 6,000"
          );
        }
      );

      await j.step(
        "6. a worker-preset connection does not list agent_manage, so set_budget is out of reach; a direct call changes nothing",
        async () => {
          const worker = await startWorker(ctx, { MCP_TOOL_PRESET: "worker" });
          workers.push(worker);
          const listed = (await worker.client.mcp.listTools()).tools.map((t) => t.name);
          j.expect(listed.includes("agent_work"), "the worker preset lists agent_work");
          j.expect(
            !listed.includes("agent_manage"),
            `the worker preset must not list agent_manage (it carries set_budget): ${JSON.stringify(listed)}`
          );
          const before = (await budgetOf(holder.agentId)).totalTokens;
          const attempt = await worker.client
            .invoke("agent_manage", {
              action: "set_budget",
              agentId: holder.agentId,
              totalTokens: 999_999_999,
            })
            .catch(() => undefined);
          j.expect(
            attempt === undefined || attempt.isError,
            "a worker-preset connection must not be able to raise a budget"
          );
          j.equal(
            (await budgetOf(holder.agentId)).totalTokens,
            before,
            "the budget is unchanged by the attempt"
          );
          expectCode(
            await send(worker.ctx, "agent_work", {
              action: "get_my_state",
              agentId: "agent-does-not-exist",
            }),
            "AGENT_NOT_FOUND"
          );
        }
      );
    } finally {
      await stopWorkers(workers);
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
