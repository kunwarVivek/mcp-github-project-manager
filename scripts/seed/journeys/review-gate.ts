import type { SeedContext } from "../runtime/context";
import { openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { guardPolicy, readPolicyField } from "../runtime/policy";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import {
  act,
  agentRecord,
  arr,
  boardState,
  boardStatusIs,
  checkNextActions,
  dataOf,
  entity,
  expectRefusal,
  handOverForReview,
  insightAbout,
  insightItems,
  outcome,
  parseNextActions,
  rec,
  registerAgent,
  send,
  setPolicy,
  str,
  teardown,
} from "./support";
import { makePool, poolCheckout, WORKER_PRESET_TOOLS } from "./support-resilience";

const JOURNEY = "review-gate";
const FEEDBACK_1 = "Refund over the limit still posts: add the guard and a failing-first test";
const FEEDBACK_2 = "Guard added but the idempotency key is ignored on replay: key the ledger entry";

/**
 * Role: reviewer and EM keeping the review gate honest (invariant 2: nothing closes without a
 * review by a different, non-ancestor agent; a handoff cannot strand a task).
 *
 *  A. submit (work product + review), withdraw it back to its holder, resubmit; withdrawal is the
 *     holder's alone and ends once a reviewer has taken the task
 *  B. independence: the author and the author's own subagent cannot approve
 *  C. policy `reviewerRoleRequired`: an engineer's verdict is NOT_A_REVIEWER (with a way forward in
 *     its own toolbox), the reviewer's approval closes the issue
 *  D. the rework loop: two rejections each reach the author with the newest reasons, the pattern is
 *     raised as rejection_loop with the call that breaks it (decompose), and the reworked task closes
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "reviewer",
  // Turns on the team's reviewerRoleRequired policy while it runs.
  serial: true,
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 220,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const label = `journey:${JOURNEY}-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    const queue = (agentId: string) => ({
      action: "checkout_task",
      agentId,
      projectId,
      reviewQueue: true,
    });
    // Journeys share one project and its review queue: a claim about this journey's own task is
    // pinned to it, so another journey's submission is never taken (nor this one's lost).
    const queueFor = (agentId: string, issueNumber: number) => ({
      ...queue(agentId),
      issueNumber,
    });
    const issueStatus = async (n: number) =>
      String((await entity(ctx, "manage_issues", { action: "get", issueId: String(n) })).status);
    const gateNow = async () =>
      readPolicyField(
        await entity(ctx, "system", { action: "policy" }),
        "workLoop.reviewerRoleRequired"
      );

    // The guard comes first: the gate turned on below is recorded in the manifest before it is
    // sent and put back in the end (or by cleanup after a kill).
    const policy = await j.step(
      "setup: the team policy in force, guarded",
      async () => {
        const report = await entity(ctx, "system", { action: "policy" });
        return {
          guard: guardPolicy(ctx.manifest, JOURNEY, report),
          gateAtStart: readPolicyField(report, "workLoop.reviewerRoleRequired"),
        };
      },
      { critical: true }
    );
    if (!policy) return;
    const { guard, gateAtStart } = policy;

    try {
      const fx = await j.step(
        "setup: an author with a subagent, an engineer who is not a reviewer, a reviewer; two tasks; the author holds task 1 with a PR that closes it",
        async () => {
          const [t1, t2] = await makePool(ctx, JOURNEY, label, [
            { step: "gate", title: "Gate task: refund limit guard" },
            { step: "loop", title: "Gate task: refund idempotency" },
          ]);
          if (!t1 || !t2) throw new Error("the fixtures were not created");
          issueNumbers.push(t1.number, t2.number);
          const author = await registerAgent(ctx, JOURNEY, "author", "engineer");
          const bystander = await registerAgent(ctx, JOURNEY, "bystander", "engineer");
          const reviewer = await registerAgent(ctx, JOURNEY, "reviewer", "reviewer");
          agentIds.push(author.agentId, bystander.agentId, reviewer.agentId);
          const claim = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, label, author.agentId)),
            "author checkout"
          );
          j.equal(claim.issueNumber, t1.number, "the author claims the oldest task");
          held.push({ agentId: author.agentId, taskId: String(t1.number) });
          // A subagent works on its parent's task.
          const sub = dataOf(
            await act(ctx, "agent_work", {
              action: "register",
              name: `${JOURNEY}-sub-${ctx.runId}`,
              role: "engineer",
              runtime: "claude-code",
              capabilities: ["typescript"],
              parentAgentId: author.agentId,
            }),
            "register subagent"
          );
          const subId = str(sub.id, "subagent id");
          const pr1 = await openPullRequest(ctx, JOURNEY, t1.number, "gate");
          return { t1, t2, author, bystander, reviewer, subId, pr1 };
        },
        { critical: true }
      );
      if (!fx) return;
      const { t1, t2, author, bystander, reviewer, subId, pr1 } = fx;
      const approveArgs = (reviewerId: string, n: number) => ({
        action: "approve_task",
        reviewerId,
        taskId: String(n),
        summary: "journey verdict",
      });

      // ---- A: submit, withdraw, resubmit -----------------------------------------------------
      await j.step(
        "A. work product + submit_for_review: the task is in the review queue and its author waits (needs_review)",
        async () => {
          await handOverForReview(ctx, author, t1.number, {
            prNumber: pr1.prNumber,
            branch: pr1.branch,
          });
          await boardStatusIs(ctx, projectId, t1, "review");
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "needs_review",
            "the submitter is waiting for a verdict"
          );
        }
      );

      await j.step(
        "A. withdraw_submission is the holder's: another agent is refused NOT_TASK_OWNER; the holder gets the task back (in progress, queue empty) with next calls in its toolbox",
        async () => {
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "withdraw_submission",
              agentId: bystander.agentId,
              taskId: String(t1.number),
            },
            "NOT_TASK_OWNER"
          );
          await boardStatusIs(ctx, projectId, t1, "review");
          const withdrawn = await act(ctx, "agent_work", {
            action: "withdraw_submission",
            agentId: author.agentId,
            taskId: String(t1.number),
          });
          j.expect(withdrawn.nextActions.length > 0, "a withdrawal says what to do next");
          for (const na of withdrawn.nextActions) {
            j.expect(
              WORKER_PRESET_TOOLS.includes(na.tool),
              `${na.tool}.${String(na.args.action)} is outside the worker preset`
            );
          }
          const back = await boardStatusIs(ctx, projectId, t1, "in_progress");
          j.expect(
            typeof back.claimedBy === "string" && back.claimedBy.includes(author.agentId),
            `the author holds the task again on the board: ${String(back.claimedBy)}`
          );
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "working",
            "the author is working again"
          );
          // Pinned: other journeys' submissions share the queue, so "the queue is empty" is not
          // provable here; the withdrawn task itself must not be claimable for review.
          const empty = outcome(
            await send(ctx, "agent_work", queueFor(reviewer.agentId, t1.number))
          );
          j.expect(
            !empty.ok && empty.code === "NOT_IN_REVIEW",
            `a withdrawn task is not in the review queue: ok=${empty.ok} [${empty.code}]`
          );
          await expectRefusal(
            ctx,
            "agent_work",
            { action: "withdraw_submission", agentId: author.agentId, taskId: String(t1.number) },
            "NOT_IN_REVIEW"
          );
        }
      );

      await j.step(
        "A. resubmitted, it is back in the queue; verdicts are possible again",
        async () => {
          await act(ctx, "agent_work", {
            action: "submit_for_review",
            agentId: author.agentId,
            taskId: String(t1.number),
            summary: "Fixed after withdrawing",
          });
          await boardStatusIs(ctx, projectId, t1, "review");
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "needs_review",
            "waiting for a verdict again"
          );
        }
      );

      // ---- B: independence --------------------------------------------------------------------
      await j.step(
        "B. the author cannot approve or reject their own work (SELF_REVIEW); the issue stays open",
        async () => {
          const own = await expectRefusal(
            ctx,
            "agent_work",
            approveArgs(author.agentId, t1.number),
            "SELF_REVIEW"
          );
          j.expect(
            /own work|different agent/i.test(own.message),
            `the refusal explains the rule: "${own.message}"`
          );
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "reject_task",
              reviewerId: author.agentId,
              taskId: String(t1.number),
              feedback: "journey: self-rejection",
            },
            "SELF_REVIEW"
          );
          j.expect(
            (await issueStatus(t1.number)).toLowerCase() !== "closed",
            "a refused self-approval leaves the issue open"
          );
        }
      );

      await j.step(
        "B. the author's own subagent cannot approve it either: an ancestor's work is never reviewed by its descendants",
        async () => {
          const refused = outcome(await send(ctx, "agent_work", approveArgs(subId, t1.number)));
          j.expect(
            !refused.ok && refused.code === "SELF_REVIEW",
            `a subagent of the submitter must be refused SELF_REVIEW, got ok=${refused.ok} [${refused.code}] ${refused.message}`
          );
          j.expect(
            (await issueStatus(t1.number)).toLowerCase() !== "closed",
            "the subagent's approval must not close the issue"
          );
          await boardStatusIs(ctx, projectId, t1, "review");
        }
      );

      // ---- C: reviewer role policy --------------------------------------------------------------
      await j.step(
        "C. reviewerRoleRequired on: an engineer's approve and reject are NOT_A_REVIEWER, with next calls inside its toolbox; nothing changes",
        async () => {
          await setPolicy(ctx, guard, { workLoop: { reviewerRoleRequired: true } });
          j.equal(await gateNow(), true, "the gate is on, read back");
          const approve = await expectRefusal(
            ctx,
            "agent_work",
            approveArgs(bystander.agentId, t1.number),
            "NOT_A_REVIEWER"
          );
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "reject_task",
              reviewerId: bystander.agentId,
              taskId: String(t1.number),
              feedback: "journey: an engineer's verdict",
            },
            "NOT_A_REVIEWER"
          );
          j.expect(approve.nextActions.length > 0, "the refusal carries a way forward");
          for (const na of approve.nextActions) {
            j.expect(
              WORKER_PRESET_TOOLS.includes(na.tool),
              `${na.tool}.${String(na.args.action)} is outside the worker preset`
            );
          }
          await checkNextActions(ctx, approve.nextActions, "NOT_A_REVIEWER");
          j.expect(
            (await issueStatus(t1.number)).toLowerCase() !== "closed",
            "a refused verdict leaves the issue open"
          );
          await boardStatusIs(ctx, projectId, t1, "review");
        }
      );

      await j.step(
        "C. once a reviewer has taken the task the submission can no longer be withdrawn (CLAIM_HELD); the reviewer's approval closes the issue",
        async () => {
          const claim = dataOf(
            await act(ctx, "agent_work", queueFor(reviewer.agentId, t1.number)),
            "review"
          );
          j.equal(claim.issueNumber, t1.number, "the reviewer receives the task");
          held.push({ agentId: reviewer.agentId, taskId: String(t1.number) });
          await expectRefusal(
            ctx,
            "agent_work",
            { action: "withdraw_submission", agentId: author.agentId, taskId: String(t1.number) },
            "CLAIM_HELD"
          );
          await act(ctx, "agent_work", approveArgs(reviewer.agentId, t1.number));
          held.length = 0;
          j.equal(
            (await issueStatus(t1.number)).toLowerCase(),
            "closed",
            "the reviewer's approval closes the issue"
          );
          const record = await agentRecord(ctx, author.agentId);
          j.expect(
            record?.currentTaskId === undefined || record.currentTaskId === null,
            "the approval releases the author"
          );
        }
      );

      // ---- D: rejection loop -----------------------------------------------------------------
      const pr2 = await j.step("D. fixture: the author takes task 2 and submits it", async () => {
        const claim = dataOf(
          await act(ctx, "agent_work", poolCheckout(projectId, label, author.agentId)),
          "author checkout 2"
        );
        j.equal(claim.issueNumber, t2.number, "the author claims task 2");
        held.push({ agentId: author.agentId, taskId: String(t2.number) });
        const pr = await openPullRequest(ctx, JOURNEY, t2.number, "loop");
        await handOverForReview(ctx, author, t2.number, {
          prNumber: pr.prNumber,
          branch: pr.branch,
        });
        await boardStatusIs(ctx, projectId, t2, "review");
        return pr;
      });
      j.expect(pr2, "the rework fixture was not created");
      if (!pr2) return;

      const reject = async (feedback: string) => {
        const claim = dataOf(
          await act(ctx, "agent_work", queueFor(reviewer.agentId, t2.number)),
          "review"
        );
        j.equal(claim.issueNumber, t2.number, "the reviewer receives task 2");
        held.push({ agentId: reviewer.agentId, taskId: String(t2.number) });
        await act(ctx, "agent_work", {
          action: "reject_task",
          reviewerId: reviewer.agentId,
          taskId: String(t2.number),
          feedback,
        });
        held.length = 0;
      };
      const reworkOf = async () => {
        const claim = dataOf(
          await act(ctx, "agent_work", poolCheckout(projectId, label, author.agentId)),
          "author rework checkout"
        );
        j.equal(claim.issueNumber, t2.number, "the rejected task goes back to its author");
        held.push({ agentId: author.agentId, taskId: String(t2.number) });
        return rec(claim.reworkFeedback, "reworkFeedback");
      };

      await j.step(
        "D. two rejections: each time the author gets the task back with the NEWEST reasons, the reviewer is released",
        async () => {
          await reject(FEEDBACK_1);
          const first = await reworkOf();
          j.expect(
            String(first.body).includes(FEEDBACK_1),
            `the first rework must carry the first feedback: ${JSON.stringify(first).slice(0, 300)}`
          );
          await handOverForReview(ctx, author, t2.number, {
            prNumber: pr2.prNumber,
            branch: pr2.branch,
            summary: "Rework 1",
          });
          await boardStatusIs(ctx, projectId, t2, "review");
          await reject(FEEDBACK_2);
          const second = await reworkOf();
          j.expect(
            String(second.body).includes(FEEDBACK_2),
            `the second rework must carry the newest feedback: ${JSON.stringify(second).slice(0, 300)}`
          );
          j.equal(
            (await agentRecord(ctx, reviewer.agentId))?.status,
            "idle",
            "the reviewer is free after each verdict"
          );
        }
      );

      await j.step(
        "D. rejection_loop is raised to pm/em/orchestrator with its evidence at the threshold and the calls that break the loop (history, decompose preview)",
        async () => {
          const items = await pollUntil(
            "rejection_loop names the task",
            () => insightItems(ctx, projectId, { role: "em", types: ["rejection_loop"] }),
            (found) => insightAbout(found, "rejection_loop", `#${t2.number}`) !== undefined,
            { timeoutMs: 45_000, everyMs: 4_000 }
          );
          const hit = insightAbout(items, "rejection_loop", `#${t2.number}`);
          j.expect(hit, `rejection_loop must name #${t2.number}`);
          if (!hit) return;
          const roles = arr(hit.roles, "roles");
          for (const role of ["pm", "em", "orchestrator"]) {
            j.expect(roles.includes(role), `rejection_loop must address ${role}`);
          }
          const rejections = arr(hit.evidence, "evidence")
            .map((e) => rec(e, "evidence"))
            .find((e) => e.metric === "rejections");
          j.expect(
            rejections !== undefined &&
              typeof rejections.value === "number" &&
              typeof rejections.threshold === "number" &&
              rejections.value >= 2 &&
              rejections.value >= rejections.threshold,
            `evidence must show at least 2 rejections at or past the threshold: ${JSON.stringify(rejections)}`
          );
          const next = parseNextActions(hit.next, "rejection_loop next");
          // pm/em/orchestrator hold manage_issues (not agent_work): the history is the issue's comments.
          j.equal(next[0]?.args.action, "list_comments", "first: read the feedback history");
          j.equal(next[0]?.args.issueNumber, t2.number, "the history is the looping task's");
          const split = next.find((na) => na.args.action === "decompose_task");
          j.expect(split !== undefined, "the loop must offer decompose_task as the way out");
          if (!split) return;
          j.equal(split.args.dryRun, true, "decompose is previewed first");
          await checkNextActions(ctx, [split], "rejection_loop decompose preview");
        }
      );

      await j.step(
        "D. the reworked task is submitted a third time and the reviewer approves it: it closes, nothing is left held",
        async () => {
          await handOverForReview(ctx, author, t2.number, {
            prNumber: pr2.prNumber,
            branch: pr2.branch,
            summary: "Rework 2",
          });
          const claim = dataOf(
            await act(ctx, "agent_work", queueFor(reviewer.agentId, t2.number)),
            "review"
          );
          j.equal(claim.issueNumber, t2.number, "the reviewer receives it a third time");
          held.length = 0;
          held.push({ agentId: reviewer.agentId, taskId: String(t2.number) });
          await act(ctx, "agent_work", approveArgs(reviewer.agentId, t2.number));
          held.length = 0;
          j.equal(
            (await issueStatus(t2.number)).toLowerCase(),
            "closed",
            "the third review closes it"
          );
          const board = await boardState(ctx, projectId, t2);
          j.equal(board.claimedBy, undefined, "no claim remains on the board");
          await guard.restore(ctx.client);
          j.equal(await gateNow(), gateAtStart, "the reviewer-role gate is back where it was");
        }
      );
    } finally {
      await guard.restore(ctx.client);
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
