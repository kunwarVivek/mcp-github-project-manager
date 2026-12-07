import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  addToProject,
  agentRecord,
  bodyWithCriteria,
  createIssue,
  ensureLabel,
  listOf,
  ok,
  okRaw,
  rec,
  registerAgent,
  type TaskFixture,
  teardown,
  verdict,
} from "./support";

const JOURNEY = "reviewer-loop";
const FEEDBACK = "Add a regression test for the double-refund replay before resubmitting";

/**
 * Role: reviewer (a reviewer agent). It lives off the review queue: take the
 * next submitted task, never judge work it did, and give a verdict that moves
 * the work on (closed, or back to its author with the reasons).
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "reviewer",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    try {
      const fx = await j.step("setup: own worker and reviewer, three tasks", async () => {
        const label = `journey:${JOURNEY}-${ctx.runId}`;
        await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
        const worker = await registerAgent(ctx, JOURNEY, "eng", "engineer");
        const reviewer = await registerAgent(ctx, JOURNEY, "rev", "reviewer");
        agentIds.push(worker.agentId, reviewer.agentId);

        const mk = (step: string, title: string) =>
          createIssue(ctx, JOURNEY, step, title, bodyWithCriteria("Journey fixture."), [label]);
        // Oldest first: the worker claims `approve`, then `reject`; `bait` stays unclaimed.
        const a = await mk("approve", "Journey task: refund limits check");
        const r = await mk("reject", "Journey task: refund replay guard");
        const b = await mk("bait", "Journey task: refund audit log");
        issueNumbers.push(a.number, r.number, b.number);
        const [approve, reject, bait] = await addToProject(ctx, JOURNEY, [a, r, b]);
        j.expect(approve && reject && bait, "fixtures were not added to the project");
        return { worker, reviewer, label, approve, reject, bait };
      });
      j.expect(fx, "setup failed; the loop cannot run");
      const { worker, reviewer, label } = fx;

      const workerClaim = {
        action: "checkout_task",
        agentId: worker.agentId,
        projectId,
        labels: [label],
        strategy: "oldest_first",
      };
      const reviewerClaim = {
        action: "checkout_task",
        agentId: reviewer.agentId,
        projectId,
        reviewQueue: true,
      };

      const submit = async (task: TaskFixture) => {
        const claim = await verdict(ctx, "agent_work", workerClaim);
        j.expect(claim.success, `worker checkout must hand out work: ${claim.message}`);
        held.push({ agentId: worker.agentId, taskId: String(claim.data.issueNumber) });
        j.equal(claim.data.issueNumber, task.number, "the worker claims the oldest open task");
        await ok(ctx, "agent_work", {
          action: "submit_for_review",
          agentId: worker.agentId,
          taskId: String(task.number),
          summary: "Implemented with tests; ready for review",
        });
      };

      await j.step("worker submits the first task for review", async () => {
        await submit(fx.approve);
      });

      await j.step(
        "review queue: the reviewer is handed the submitted task, not the open ones",
        async () => {
          const claim = await verdict(ctx, "agent_work", reviewerClaim);
          j.expect(
            claim.success,
            `the review queue must hand out the submitted task: ${claim.message}`
          );
          held.push({ agentId: reviewer.agentId, taskId: String(claim.data.issueNumber) });
          j.equal(
            claim.data.issueNumber,
            fx.approve.number,
            `only #${fx.approve.number} was submitted; #${fx.reject.number} and #${fx.bait.number} are still open`
          );
        }
      );

      await j.step("independence: the author cannot approve their own work", async () => {
        const own = await verdict(ctx, "agent_work", {
          action: "approve_task",
          reviewerId: worker.agentId,
          taskId: String(fx.approve.number),
          summary: "self-approval attempt",
        });
        j.expect(!own.success, "an agent approved the task it submitted");
        j.expect(
          /own work|cannot review|different agent/i.test(own.message),
          `the refusal must say the author cannot review their own work: "${own.message}"`
        );
        const issue = rec(
          await ok(ctx, "manage_issues", { action: "get", issueId: String(fx.approve.number) }),
          "issue"
        );
        j.expect(
          String(issue.status).toLowerCase() !== "closed",
          "a refused self-approval must leave the issue open"
        );
      });

      await j.step("approve: the issue closes and nobody holds the claim any more", async () => {
        const approved = await verdict(ctx, "agent_work", {
          action: "approve_task",
          reviewerId: reviewer.agentId,
          taskId: String(fx.approve.number),
          summary: "Meets every acceptance criterion",
        });
        j.expect(approved.success, `approve must succeed: ${approved.message}`);
        held.length = 0;
        const issue = rec(
          await ok(ctx, "manage_issues", { action: "get", issueId: String(fx.approve.number) }),
          "issue"
        );
        j.equal(String(issue.status).toLowerCase(), "closed", "approval closes the issue");
        for (const who of [worker, reviewer]) {
          const record = await agentRecord(ctx, who.agentId);
          j.expect(record, `${who.name} vanished from the registry`);
          j.expect(
            record.currentTaskId === undefined || record.currentTaskId === null,
            `${who.name} still holds ${String(record.currentTaskId)} after approval`
          );
          j.equal(record.status, "idle", `${who.name} is free after approval`);
        }
        const second = await verdict(ctx, "agent_work", {
          action: "approve_task",
          reviewerId: reviewer.agentId,
          taskId: String(fx.approve.number),
        });
        j.expect(!second.success, "a verdict is recorded once; a second approval must be refused");
      });

      await j.step("worker submits the second task for review", async () => {
        await submit(fx.reject);
      });

      await j.step(
        "reject: feedback is recorded on the task and the author is free to rework",
        async () => {
          const claim = await verdict(ctx, "agent_work", reviewerClaim);
          j.expect(
            claim.success,
            `the review queue must hand out the second submission: ${claim.message}`
          );
          held.push({ agentId: reviewer.agentId, taskId: String(claim.data.issueNumber) });
          j.equal(claim.data.issueNumber, fx.reject.number, "the next submitted task is reviewed");

          const rejected = await verdict(ctx, "agent_work", {
            action: "reject_task",
            reviewerId: reviewer.agentId,
            taskId: String(fx.reject.number),
            feedback: FEEDBACK,
          });
          j.expect(rejected.success, `reject must succeed: ${rejected.message}`);
          held.length = 0;

          const comments = listOf(
            await okRaw(ctx, "manage_issues", {
              action: "list_comments",
              issueNumber: fx.reject.number,
            }),
            "comments",
            "items"
          ).map((c, i) => rec(c, `comment[${i}]`));
          j.expect(
            comments.some((c) => typeof c.body === "string" && c.body.includes(FEEDBACK)),
            "the rejection feedback must be on the issue where the author will read it"
          );
          const record = await agentRecord(ctx, worker.agentId);
          j.expect(record, "worker vanished from the registry");
          j.expect(
            record.currentTaskId === undefined || record.currentTaskId === null,
            "the rejected author must be released from the task"
          );
        }
      );

      await j.step(
        "feedback reaches the worker: re-claiming the rejected task carries the reviewer's reasons",
        async () => {
          const claim = await verdict(ctx, "agent_work", workerClaim);
          j.expect(claim.success, `the rejected task must return to the pool: ${claim.message}`);
          held.push({ agentId: worker.agentId, taskId: String(claim.data.issueNumber) });
          j.equal(claim.data.issueNumber, fx.reject.number, "the rejected task is claimable again");
          const feedback = rec(claim.data.reworkFeedback, "reworkFeedback");
          j.expect(
            typeof feedback.body === "string" && feedback.body.includes(FEEDBACK),
            `the worker must be told why it was rejected: ${JSON.stringify(feedback)}`
          );
        }
      );
    } finally {
      await j.step("teardown: release claims, deregister agents, close the fixtures", async () => {
        await teardown(ctx, held, agentIds, issueNumbers);
      });
    }
  },
});
