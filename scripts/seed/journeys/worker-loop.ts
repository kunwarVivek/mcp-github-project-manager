import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  type AgentHandle,
  addToProject,
  agentRecord,
  bodyWithCriteria,
  createIssue,
  ensureLabel,
  int,
  listOf,
  ok,
  okRaw,
  rec,
  registerAgent,
  type TaskFixture,
  teardown,
  verdict,
} from "./support";

const JOURNEY = "worker-loop";

interface Fixtures {
  worker: AgentHandle;
  label: string;
  /** Oldest task, declared blocked by an open issue: must never be handed out. */
  blocked: TaskFixture;
  /** Claimable task. */
  ready: TaskFixture;
  blocker: { number: number };
}

/**
 * Role: worker (an engineer agent). The loop it lives in is: ask for work,
 * get everything needed to start, survive a crash, give work back. Each step
 * names the decision the worker takes from the answer.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "worker",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    let fx: Fixtures | undefined;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    try {
      fx = await j.step("setup: own worker, own task pool (one blocked, one ready)", async () => {
        const label = `journey:${JOURNEY}-${ctx.runId}`;
        await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
        const worker = await registerAgent(ctx, JOURNEY, "eng", "engineer");
        agentIds.push(worker.agentId);

        // Created oldest first: the blocked task is the oldest, so an
        // oldest_first claim picks it unless blockers are honoured.
        const blocker = await createIssue(
          ctx,
          JOURNEY,
          "blocker",
          "Journey blocker: payout partner contract",
          "Open until legal signs; not on the board.",
          []
        );
        const blockedIssue = await createIssue(
          ctx,
          JOURNEY,
          "blocked",
          "Journey task: settle partner payouts",
          bodyWithCriteria("Depends on the partner contract."),
          [label]
        );
        const readyIssue = await createIssue(
          ctx,
          JOURNEY,
          "ready",
          "Journey task: POST /refunds validation",
          bodyWithCriteria("Validate refund requests before processing."),
          [label]
        );
        issueNumbers.push(blocker.number, blockedIssue.number, readyIssue.number);

        await ok(ctx, "manage_issues", {
          action: "add_blocker",
          issueId: String(blockedIssue.number),
          blockingIssueId: String(blocker.number),
        });
        const [blocked, ready] = await addToProject(ctx, JOURNEY, [blockedIssue, readyIssue]);
        j.expect(blocked && ready, "fixtures were not added to the project");

        const deps = await okRaw(ctx, "manage_issues", {
          action: "list_dependencies",
          issueId: String(blockedIssue.number),
          dependencyDirection: "blocked_by",
        });
        const blockers = listOf(deps, "dependencies", "items").map((d, i) =>
          int(rec(d, `dependency[${i}]`).blockingIssueNumber, "blockingIssueNumber")
        );
        j.expect(
          blockers.includes(blocker.number),
          `the blocked task must list #${blocker.number} as its blocker (listed ${JSON.stringify(blockers)})`
        );
        return { worker, label, blocked, ready, blocker };
      });
      const f = fx;
      j.expect(f, "setup failed; the loop cannot run");

      const claimArgs = {
        action: "checkout_task",
        agentId: f.worker.agentId,
        projectId,
        labels: [f.label],
        strategy: "oldest_first",
      };

      await j.step(
        "ask for work: the task handed out is claimable, never the blocked one, with a branch to start on",
        async () => {
          const claim = await verdict(ctx, "agent_work", claimArgs);
          j.expect(claim.success, `checkout must hand out a task: ${claim.message}`);
          j.equal(
            claim.data.issueNumber,
            f.ready.number,
            `the oldest task #${f.blocked.number} is blocked and must be skipped`
          );
          held.push({ agentId: f.worker.agentId, taskId: String(f.ready.number) });
          j.expect(
            typeof claim.data.issueTitle === "string" && claim.data.issueTitle.length > 0,
            "checkout must name the task"
          );
          j.expect(
            typeof claim.data.issueBody === "string" &&
              claim.data.issueBody.includes("Acceptance Criteria"),
            "checkout must carry the issue body, acceptance criteria included"
          );
          j.expect(
            typeof claim.data.branchSuggestion === "string" &&
              claim.data.branchSuggestion.length > 0,
            "checkout must suggest a branch name"
          );
          j.expect(
            Array.isArray(claim.data.labels) && claim.data.labels.includes(f.label),
            "checkout must report the task's labels"
          );
          j.expect(
            typeof claim.data.claimedAt === "string",
            "checkout must say when the claim began"
          );
        }
      );

      await j.step(
        "understand the task: context lists the acceptance criteria as items to tick off",
        async () => {
          const context = rec(
            await ok(ctx, "agent_work", {
              action: "get_task_context",
              issueNumber: f.ready.number,
            }),
            "task context"
          );
          const criteria = listOf(context.acceptanceCriteria, "acceptanceCriteria");
          j.equal(criteria.length, 3, "one acceptance criterion per checklist item");
          j.expect(
            criteria.some((c) => typeof c === "string" && /idempotency key/i.test(c)),
            `the idempotency criterion is missing from ${JSON.stringify(criteria)}`
          );
          const issue = rec(context.issue, "context.issue");
          j.equal(issue.number, f.ready.number, "context describes the claimed task");
          j.expect(
            typeof context.branchSuggestion === "string" && context.branchSuggestion.length > 0,
            "context must suggest a branch"
          );
        }
      );

      await j.step(
        "resume after a crash: asking again while holding returns the held task and claims nothing new",
        async () => {
          const again = await verdict(ctx, "agent_work", claimArgs);
          j.equal(again.data.issueNumber, f.ready.number, "the held task is returned, not another");
          j.expect(
            typeof again.data.issueTitle === "string" && again.data.issueTitle.length > 0,
            "the held task is named so the worker can pick it up"
          );
          const record = await agentRecord(ctx, f.worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.equal(record.currentTaskId, String(f.ready.number), "the claim is unchanged");
          j.equal(record.status, "working", "the worker is still working");
        }
      );

      await j.step("report progress: a heartbeat on the held task is accepted", async () => {
        await ok(ctx, "agent_work", {
          action: "heartbeat",
          agentId: f.worker.agentId,
          status: "working",
          taskId: String(f.ready.number),
          progress: 40,
          progressSummary: "validation written, tests pending",
        });
      });

      await j.step(
        "give work back: release tells the truth, and a task not held is refused",
        async () => {
          const released = await verdict(ctx, "agent_work", {
            action: "release_task",
            agentId: f.worker.agentId,
            taskId: String(f.ready.number),
            reason: "journey: handing back to test release",
          });
          j.expect(released.success, `release of a held task must succeed: ${released.message}`);
          held.length = 0;
          j.expect(
            released.message.includes(String(f.ready.number)),
            `release must name the task it released: "${released.message}"`
          );
          const record = await agentRecord(ctx, f.worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.expect(
            record.currentTaskId === undefined || record.currentTaskId === null,
            "the worker no longer holds a task"
          );
          j.equal(record.status, "idle", "the worker is free again");

          const again = await verdict(ctx, "agent_work", {
            action: "release_task",
            agentId: f.worker.agentId,
            taskId: String(f.ready.number),
          });
          j.expect(!again.success, "releasing a task that is no longer held must be refused");
          j.expect(
            /does not own|not own|not hold|not held/i.test(again.message),
            `the refusal must say the agent does not own the task: "${again.message}"`
          );
          const foreign = await verdict(ctx, "agent_work", {
            action: "release_task",
            agentId: f.worker.agentId,
            taskId: String(f.blocked.number),
          });
          j.expect(!foreign.success, "releasing a task that was never claimed must be refused");
        }
      );

      await j.step(
        "pick up again: the released task is back in the pool, the blocked one still is not",
        async () => {
          const claim = await verdict(ctx, "agent_work", claimArgs);
          j.expect(claim.success, `checkout after release must hand out work: ${claim.message}`);
          held.push({ agentId: f.worker.agentId, taskId: String(f.ready.number) });
          j.equal(
            claim.data.issueNumber,
            f.ready.number,
            `released task #${f.ready.number} returns to the pool; blocked #${f.blocked.number} stays out`
          );
        }
      );
    } finally {
      await j.step(
        "teardown: release claim, deregister the worker, close the fixtures",
        async () => {
          await teardown(ctx, held, agentIds, issueNumbers);
        }
      );
    }
  },
});
