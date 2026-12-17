import type { SeedContext } from "../runtime/context";
import { openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  type AgentHandle,
  act,
  addToProject,
  agentRecord,
  arr,
  bodyWithCriteria,
  checkNextActions,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
  expectCode,
  expectRefusal,
  int,
  listAll,
  type NextAction,
  outcome,
  rec,
  registerAgent,
  send,
  submitWorkProduct,
  submitWorkProductRaw,
  type TaskFixture,
  teardown,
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

        await act(ctx, "manage_issues", {
          action: "add_blocker",
          issueId: String(blockedIssue.number),
          blockingIssueId: String(blocker.number),
        });
        const [blocked, ready] = await addToProject(ctx, JOURNEY, [blockedIssue, readyIssue]);
        j.expect(blocked && ready, "fixtures were not added to the project");

        const deps = await listAll(ctx, "manage_issues", {
          action: "list_dependencies",
          issueId: String(blockedIssue.number),
          dependencyDirection: "blocked_by",
        });
        const blockers = deps.items.map((d, i) =>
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

      /** What the worker sees when it asks "where am I and what next?". */
      const myState = async () => {
        const result = await act(ctx, "agent_work", {
          action: "get_my_state",
          agentId: f.worker.agentId,
        });
        const data = dataOf(result, "get_my_state");
        const agent = rec(data.agent, "state.agent");
        const task = data.task === null ? null : rec(data.task, "state.task");
        const heartbeat = rec(data.heartbeat, "state.heartbeat");
        return { result, agent, task, heartbeat, budget: data.budget, actions: result.nextActions };
      };
      const hasAction = (actions: NextAction[], name: string) =>
        actions.some((a) => a.tool === "agent_work" && a.args.action === name);

      await j.step(
        "before any work: the worker is idle and, with no default project, the state recommends picking one",
        async () => {
          const s = await myState();
          j.equal(s.agent.id, f.worker.agentId, "state describes this worker");
          j.equal(s.agent.status, "idle", "a fresh worker is idle");
          j.equal(s.task, null, "a fresh worker holds no task");
          j.equal(s.heartbeat.isStale, false, "a worker that just registered is not stale");
          // The seed server has no PROJECT_ID, so the way out of idle is to pick a project first.
          // `manage_project` is outside the worker preset, so the product routes there through
          // `discover_tools` (agent_work/next-actions.ts chooseProjectAction).
          const first = s.actions[0] as NextAction | undefined;
          j.expect(
            first !== undefined &&
              first.tool === "discover_tools" &&
              typeof first.args.query === "string" &&
              /project/i.test(first.args.query),
            `with no default project an idle worker's first recommendation is to discover how to list projects, got ${JSON.stringify(s.actions.map((a) => `${a.tool}/${a.args.action ?? JSON.stringify(a.args)}`))}`
          );
          // Claiming is a write (and would take any repo task): the call is validated, the step below claims.
          await checkNextActions(ctx, s.actions, "idle get_my_state");
        }
      );

      await j.step(
        "ask for work: the task handed out is claimable, never the blocked one, with a branch to start on",
        async () => {
          const result = await act(ctx, "agent_work", claimArgs);
          const claim = dataOf(result, "checkout");
          j.equal(claim.success, true, `checkout must hand out a task: ${result.message}`);
          j.equal(
            claim.issueNumber,
            f.ready.number,
            `the oldest task #${f.blocked.number} is blocked and must be skipped`
          );
          held.push({ agentId: f.worker.agentId, taskId: String(f.ready.number) });
          j.expect(
            typeof claim.issueTitle === "string" && claim.issueTitle.length > 0,
            "checkout must name the task"
          );
          j.expect(
            typeof claim.issueBody === "string" && claim.issueBody.includes("Acceptance Criteria"),
            "checkout must carry the issue body, acceptance criteria included"
          );
          j.expect(
            typeof claim.branchSuggestion === "string" && claim.branchSuggestion.length > 0,
            "checkout must suggest a branch name"
          );
          j.expect(
            Array.isArray(claim.labels) && claim.labels.includes(f.label),
            "checkout must report the task's labels"
          );
          j.expect(typeof claim.claimedAt === "string", "checkout must say when the claim began");
          j.expect(
            result.nextActions.length >= 1,
            "a successful checkout recommends how to start the work"
          );
          await checkNextActions(ctx, result.nextActions, "checkout_task");
        }
      );

      await j.step(
        "while holding: the state names the held task and recommends heartbeat, submit or release",
        async () => {
          const s = await myState();
          j.equal(s.agent.status, "working", "the worker is working");
          j.expect(s.task !== null, "the worker holds a task");
          if (s.task === null) return;
          j.equal(s.task.taskId, String(f.ready.number), "the task is the one handed out");
          j.equal(s.task.issueNumber, f.ready.number, "the task's issue number");
          j.expect(
            typeof s.task.title === "string" && s.task.title.length > 0,
            "the held task has a title"
          );
          for (const name of ["heartbeat", "submit_for_review", "release_task"]) {
            j.expect(
              hasAction(s.actions, name),
              `a working agent should be offered ${name}, got ${JSON.stringify(s.actions.map((a) => a.args.action))}`
            );
          }
          await checkNextActions(ctx, s.actions, "holding get_my_state", { execute: true });
        }
      );

      await j.step(
        "understand the task: context lists the acceptance criteria as items to tick off",
        async () => {
          const context = dataOf(
            await act(ctx, "agent_work", {
              action: "get_task_context",
              taskId: String(f.ready.number),
            }),
            "task context"
          );
          const criteria = arr(context.acceptanceCriteria, "acceptanceCriteria");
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
        "resume after a crash: asking again while holding is refused, names the held task and how to continue",
        async () => {
          const again = await expectRefusal(ctx, "agent_work", claimArgs, "TASK_ALREADY_HELD");
          j.expect(
            again.message.includes(String(f.ready.number)),
            `the refusal must name the held task #${f.ready.number}: "${again.message}"`
          );
          j.expect(
            /get_task_context/.test(again.message) &&
              /release_task|complete_task/.test(again.message),
            `the refusal must say how to continue or give the task up: "${again.message}"`
          );
          await checkNextActions(ctx, again.nextActions, "TASK_ALREADY_HELD");
          const record = await agentRecord(ctx, f.worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.equal(record.currentTaskId, String(f.ready.number), "the claim is unchanged");
          j.equal(record.status, "working", "the worker is still working");
        }
      );

      await j.step(
        "report progress: the recommended heartbeat, with progress, is accepted",
        async () => {
          const s = await myState();
          const beat = s.actions.find((a) => hasAction([a], "heartbeat"));
          j.expect(beat !== undefined, "the state offered no heartbeat call");
          if (!beat) return;
          await act(ctx, beat.tool, {
            ...beat.args,
            progress: 40,
            progressSummary: "validation written, tests pending",
          });
          const after = await myState();
          j.equal(after.heartbeat.isStale, false, "a worker that just beat is not stale");
        }
      );

      await j.step(
        "give work back: release tells the truth, and a task not held is refused",
        async () => {
          const released = await act(ctx, "agent_work", {
            action: "release_task",
            agentId: f.worker.agentId,
            taskId: String(f.ready.number),
            reason: "journey: handing back to test release",
          });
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

          const again = outcome(
            await send(ctx, "agent_work", {
              action: "release_task",
              agentId: f.worker.agentId,
              taskId: String(f.ready.number),
            })
          );
          j.expect(!again.ok, "releasing a task that is no longer held must be refused");
          j.expect(
            /does not own|not own|not hold|not held/i.test(again.message),
            `the refusal must say the agent does not own the task: [${again.code}] "${again.message}"`
          );
          const foreign = outcome(
            await send(ctx, "agent_work", {
              action: "release_task",
              agentId: f.worker.agentId,
              taskId: String(f.blocked.number),
            })
          );
          j.expect(!foreign.ok, "releasing a task that was never claimed must be refused");
          const idle = await myState();
          j.equal(idle.task, null, "after release the state shows no held task");
        }
      );

      await j.step(
        "pick up again: the released task is back in the pool, the blocked one still is not",
        async () => {
          const claim = dataOf(await act(ctx, "agent_work", claimArgs), "re-checkout");
          held.push({ agentId: f.worker.agentId, taskId: String(f.ready.number) });
          j.equal(
            claim.issueNumber,
            f.ready.number,
            `released task #${f.ready.number} returns to the pool; blocked #${f.blocked.number} stays out`
          );
        }
      );

      await j.step(
        "no shortcut: complete_task is refused REVIEW_REQUIRED and names the way through review",
        async () => {
          const refused = await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "complete_task",
              agentId: f.worker.agentId,
              taskId: String(f.ready.number),
              summary: "journey: trying to skip the review",
              autoCheckoutNext: false,
            },
            "REVIEW_REQUIRED"
          );
          j.expect(
            /submit_for_review/.test(refused.message) &&
              refused.nextActions.some((a) => a.args.action === "submit_for_review"),
            `the refusal must point at submit_for_review: "${refused.message}"`
          );
          const record = await agentRecord(ctx, f.worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.equal(record.currentTaskId, String(f.ready.number), "the refusal kept the claim");
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(f.ready.number),
          });
          j.expect(
            String(issue.status).toLowerCase() !== "closed",
            "a refused complete_task must not close the issue"
          );
        }
      );

      await j.step(
        "no review without a PR: submit_for_review, a PR-less work product and a foreign or missing PR are refused",
        async () => {
          const bare = await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "submit_for_review",
              agentId: f.worker.agentId,
              taskId: String(f.ready.number),
              summary: "journey: no work product yet",
            },
            "PR_REQUIRED"
          );
          j.expect(
            /submit_work_product/.test(bare.message),
            `PR_REQUIRED must name submit_work_product: "${bare.message}"`
          );
          // The policy requires a linked PR: a stated reason is not accepted instead.
          expectCode(
            await submitWorkProductRaw(ctx, f.worker, f.ready.number, {
              noPrReason: "journey: no PR on purpose",
            }),
            "PR_REQUIRED"
          );
          expectCode(
            await submitWorkProductRaw(ctx, f.worker, f.ready.number, { prNumber: 999_999_999 }),
            "PR_NOT_FOUND"
          );
          const stranger = await openPullRequest(ctx, JOURNEY, f.ready.number, "no-link", {
            closes: false,
          });
          expectCode(
            await submitWorkProductRaw(ctx, f.worker, f.ready.number, {
              prNumber: stranger.prNumber,
              branch: stranger.branch,
            }),
            "PR_NOT_LINKED"
          );
          const record = await agentRecord(ctx, f.worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.equal(record.status, "working", "every refusal left the worker working");
          const stored = await listAll(ctx, "agent_manage", {
            action: "list_work_products",
            taskId: String(f.ready.number),
          });
          j.equal(stored.items.length, 0, "a refused work product must not be recorded");
        }
      );

      await j.step(
        "only the holder submits: another agent's work product for the task is NOT_TASK_OWNER",
        async () => {
          const intruder = await registerAgent(ctx, JOURNEY, "intruder", "engineer");
          agentIds.push(intruder.agentId);
          const pr = await openPullRequest(ctx, JOURNEY, f.ready.number, "intruder");
          const refused = expectCode(
            await submitWorkProductRaw(ctx, intruder, f.ready.number, {
              prNumber: pr.prNumber,
              branch: pr.branch,
            }),
            "NOT_TASK_OWNER"
          );
          j.expect(
            refused.message.includes(String(f.ready.number)),
            `the refusal must name the task: "${refused.message}"`
          );
        }
      );

      await j.step(
        "hand over: a work product with a PR that closes the issue, then submit for review; the state says to wait",
        async () => {
          const pr = await openPullRequest(ctx, JOURNEY, f.ready.number, "delivery");
          const product = await submitWorkProduct(ctx, f.worker, f.ready.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
          });
          j.equal(product.prNumber, pr.prNumber, "the work product records the linked PR");
          const submitted = await act(ctx, "agent_work", {
            action: "submit_for_review",
            agentId: f.worker.agentId,
            taskId: String(f.ready.number),
            summary: "Implemented with tests; ready for review",
          });
          await checkNextActions(ctx, submitted.nextActions, "submit_for_review");
          const s = await myState();
          j.equal(s.agent.status, "needs_review", "a submitted worker waits for review");
          j.expect(
            s.actions.length >= 1 && hasAction([s.actions[0] as NextAction], "check_work_status"),
            `an agent in review is told to check the verdict, got ${JSON.stringify(s.actions.map((a) => a.args.action))}`
          );
          await checkNextActions(ctx, s.actions, "in-review get_my_state");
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
