import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, sleep } from "../runtime/util";
import { maybe, need } from "../state";
import {
  act,
  agentRecord,
  arr,
  boardState,
  boardStatusIs,
  dataOf,
  ensureLabel,
  entity,
  expectCode,
  expectRefusal,
  int,
  listAll,
  type NextAction,
  type Outcome,
  outcome,
  rec,
  registerAgent,
  StepRefused,
  send,
  str,
  submitWorkProduct,
  submitWorkProductRaw,
  teardown,
} from "./support";
import { completeAfterGitHubFault, materializeRecorder } from "./support-materialize";

const JOURNEY = "loop-e2e";
const FEEDBACK = "Cover the over-limit refund with a test that asserts the typed error";

/** Issue numbers of the materialized tasks and their node ids, read back from GitHub. */
interface Task {
  number: number;
  nodeId: string;
}

/**
 * Role: the whole delivery loop, PRD to done, with state read back at every hop:
 * a PRD issue -> tasks materialized from it (linked to the PRD, one blocked by the other) ->
 * checkout -> heartbeat (blocked, then working: the board shows it) -> strict gates
 * (no completing around the review, no review without a PR that closes the issue) ->
 * review (the board keeps `review`; the pool cannot take the item) -> reject with feedback ->
 * rework held for its author -> re-review -> approve (closes the issue, does not merge the PR) ->
 * the dependent task becomes claimable.
 *
 * Without an AI provider the PRD and the tasks are written by hand (a `prd` issue and
 * `materialize_tasks` with a hand-written plan); the model-backed path stays an AI_UNAVAILABLE assertion.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "worker",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const runTag = need(ctx.shared, "labels.runTag");
    const label = `journey:${JOURNEY}-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    try {
      const fx = await j.step(
        "setup: author, reviewer and rival agents, the PRD issue",
        async () => {
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          await ensureLabel(ctx, "prd", "Product requirements document");
          const author = await registerAgent(ctx, JOURNEY, "author", "engineer");
          const reviewer = await registerAgent(ctx, JOURNEY, "reviewer", "reviewer");
          const rival = await registerAgent(ctx, JOURNEY, "rival", "engineer");
          agentIds.push(author.agentId, reviewer.agentId, rival.agentId);

          const created = dataOf(
            await act(ctx, "manage_issues", {
              action: "create",
              title: `PRD: Refund limits [${ctx.runId}]`,
              description: [
                "## Overview",
                "Customers cannot refund more than the original charge.",
                "",
                "## Objectives",
                "- Reject over-limit refunds with a typed error",
                "- Make refund replays idempotent",
                "",
                `Seed run: ${ctx.runId} (journey ${JOURNEY})`,
              ].join("\n"),
              labels: [runTag, "prd"],
            }),
            "create PRD issue"
          );
          const prd = {
            number: int(created.number, "prd number"),
            nodeId: str(created.id, "prd id"),
          };
          issueNumbers.push(prd.number);
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "issue",
            id: prd.nodeId,
            number: prd.number,
            cleanup: {
              tool: "manage_issues",
              args: { action: "update", issueId: String(prd.number), status: "closed" },
            },
          });
          return { author, reviewer, rival, prd };
        }
      );
      j.expect(fx, "setup failed; the loop cannot run");
      const { author, reviewer, rival, prd } = fx;

      await j.step(
        "the model-backed PRD draft is refused AI_UNAVAILABLE without a provider, naming what to configure",
        async () => {
          if (maybe(ctx.shared, "preflight.aiAvailable") === true) {
            ctx.log("an AI provider is configured: the AI_UNAVAILABLE assertion does not apply");
            return;
          }
          const reply = await send(ctx, "ai_generate", {
            action: "draft_prd",
            projectIdea: "Refund limits for card payments, enforced before settlement",
            projectName: "Refund limits",
            author: "seed",
            apply: true,
          });
          const result = expectCode(reply, "AI_UNAVAILABLE");
          j.expect(
            /API_KEY|provider/i.test(result.message),
            `AI_UNAVAILABLE must say what to configure: "${result.message.slice(0, 200)}"`
          );
        }
      );

      // ---- tasks materialized from the PRD ---------------------------------
      const plan = [
        {
          id: "t1",
          title: `Task: enforce the refund limit [${ctx.runId}]`,
          description: "Reject refunds above the charge with a typed error.",
          acceptanceCriteria: [{ description: "Over-limit refund returns REFUND_OVER_LIMIT" }],
          dependencies: [],
        },
        {
          id: "t2",
          title: `Task: refund replay guard [${ctx.runId}]`,
          description: "Replaying one idempotency key never refunds twice.",
          acceptanceCriteria: [{ description: "Replay returns the original refund" }],
          dependencies: [{ id: "t1" }],
        },
      ];
      let tasks: Task[] = [];

      // Everything a materialize call wrote has a way out, whatever its outcome (see materializeRecorder).
      const recordWritten = materializeRecorder(ctx.manifest, {
        domain: `journey:${JOURNEY}`,
        projectId,
      });
      /** A call whose outcome the caller judges, ok or not, with whatever it wrote already on record. */
      const call = async (tool: string, args: Record<string, unknown>): Promise<Outcome> => {
        const result = outcome(await send(ctx, tool, args));
        recordWritten(result.data);
        return result;
      };
      const materialize = (extra: Record<string, unknown>) =>
        call("ai_generate", {
          action: "materialize_tasks",
          projectId,
          tasks: plan,
          labelPrefix: label,
          prd: String(prd.number),
          ...extra,
        });
      /** The plan's issues as GitHub lists them: the label of the plan, the PRD itself left out. */
      const planIssues = async () =>
        (
          await listAll(ctx, "manage_issues", {
            action: "list",
            labels: [label],
            status: "all",
            limit: 100,
          })
        ).items.filter((i) => i.number !== prd.number);
      /** GitHub lists a new iteration a moment late; a re-run must find what the earlier call made. */
      const sprintsListed = (ids: readonly unknown[]) =>
        pollUntil(
          "the sprints the first run created are listed",
          async () =>
            (
              await listAll(ctx, "manage_sprints", { action: "list", projectId, limit: 100 })
            ).items.map((s) => s.id),
          (listed) => ids.every((id) => listed.includes(id)),
          { timeoutMs: 45_000, everyMs: 3_000 }
        );

      await j.step(
        "materialize_tasks (hand-written plan): a dry run writes nothing, the real run links every task to the PRD and the dependency",
        async () => {
          const dry = dataOf(await materialize({ dryRun: true }), "materialize dry run");
          j.equal(dry.dryRun, true, "the preview says it is a dry run");
          const planned = arr(dry.plan, "plan");
          j.equal(planned.length, 2, "the preview plans both tasks");
          j.equal(
            (
              await listAll(ctx, "manage_issues", {
                action: "list_sub_issues",
                issueNumber: prd.number,
              })
            ).items.length,
            0,
            "a dry run must not create sub-issues of the PRD"
          );

          // A GitHub-side fault part-way leaves the call's creations on record and is completed once by the
          // call the outcome offers; any other failure is the step's.
          const attempt = await materialize({});
          const real = attempt.ok
            ? dataOf(attempt, "materialize")
            : await completeAfterGitHubFault(
                {
                  j,
                  projectId,
                  prd: String(prd.number),
                  labelPrefix: label,
                  tasks: plan,
                  call,
                  sprintsListed,
                  planIssues,
                  log: ctx.log,
                },
                attempt
              );
          const created = arr(real.issues, "issues").map((x) => rec(x, "materialized issue"));
          j.equal(created.length, 2, "both tasks became issues");
          const byTitle = new Map(created.map((c) => [String(c.title), int(c.number, "number")]));
          const numbers = plan.map((p) => byTitle.get(p.title));
          j.expect(
            numbers.every((n) => n !== undefined),
            `materialized issues do not match the plan titles: ${JSON.stringify([...byTitle])}`
          );
          const resolved: Task[] = [];
          for (const n of numbers) {
            if (n === undefined) continue;
            issueNumbers.push(n);
            const issue = await entity(ctx, "manage_issues", { action: "get", issueId: String(n) });
            j.expect(
              typeof issue.description === "string" &&
                issue.description.includes(`PRD #${prd.number}`),
              `#${n} must name its PRD in the body: ${String(issue.description).slice(0, 200)}`
            );
            resolved.push({ number: n, nodeId: str(issue.id, `#${n} node id`) });
          }
          tasks = resolved;

          const children = (
            await listAll(ctx, "manage_issues", {
              action: "list_sub_issues",
              issueNumber: prd.number,
            })
          ).items.map((c) => c.number);
          for (const t of tasks) {
            j.expect(
              children.includes(t.number),
              `PRD #${prd.number} must list #${t.number} as a sub-issue, lists ${JSON.stringify(children)}`
            );
          }
          const second = tasks[1];
          j.expect(second !== undefined, "the second task is missing");
          if (second) {
            const deps = await listAll(ctx, "manage_issues", {
              action: "list_dependencies",
              issueId: String(second.number),
              dependencyDirection: "blocked_by",
            });
            j.expect(
              deps.items.some((d) => d.blockingIssueNumber === tasks[0]?.number),
              `#${second.number} must be blocked by #${tasks[0]?.number}: ${JSON.stringify(deps.items)}`
            );
          }

          // The same plan again finds its issues instead of creating a second set.
          const repeat = await materialize({});
          if (!repeat.ok) throw new StepRefused(repeat);
          const again = dataOf(repeat, "materialize again");
          j.equal(arr(again.issues, "issues").length, 0, "re-running the plan creates no issue");
          j.equal(
            arr(again.skipped, "skipped").length,
            2,
            "re-running the plan reports both as skipped"
          );
        }
      );
      j.expect(tasks.length === 2, "the tasks were not materialized; the loop cannot run");
      const [first, second] = tasks as [Task, Task];

      await j.step("get_prd reads the PRD back with the tasks planned from it", async () => {
        const stored = dataOf(
          await act(ctx, "ai_generate", { action: "get_prd", prd: String(prd.number) }),
          "get_prd"
        );
        const listed = arr(stored.tasks, "prd.tasks").map((t) => rec(t, "prd task").issueNumber);
        j.expect(
          listed.includes(String(first.number)) && listed.includes(String(second.number)),
          `get_prd lists ${JSON.stringify(listed)} but the tasks are #${first.number} and #${second.number}`
        );
      });

      const claimArgs = (agentId: string) => ({
        action: "checkout_task",
        agentId,
        projectId,
        labels: [label],
        strategy: "oldest_first",
      });
      const claimedBoard = async (status: string, what: string) => {
        const state = await boardStatusIs(ctx, projectId, first, status);
        j.expect(
          state.status === status,
          `${what}: board says ${state.status}, expected ${status}`
        );
        return state;
      };

      await j.step(
        "checkout: the first task is handed out (the dependent one is not), and the board names the author",
        async () => {
          const claim = dataOf(await act(ctx, "agent_work", claimArgs(author.agentId)), "checkout");
          held.push({ agentId: author.agentId, taskId: String(first.number) });
          j.equal(claim.issueNumber, first.number, "the unblocked task is handed out");
          const state = await claimedBoard("in_progress", "after checkout");
          j.expect(
            typeof state.claimedBy === "string" && state.claimedBy.includes(author.agentId),
            `the board's agent_claimed_by must name ${author.agentId}, got ${String(state.claimedBy)}`
          );
          const record = await agentRecord(ctx, author.agentId);
          j.equal(record?.currentTaskId, String(first.number), "the registry holder is the author");
        }
      );

      await j.step(
        "heartbeat blocked then working: the board shows the block, then clears it",
        async () => {
          await act(ctx, "agent_work", {
            action: "heartbeat",
            agentId: author.agentId,
            status: "blocked",
            taskId: String(first.number),
            blockerDescription: "Waiting on the limits table schema",
          });
          await claimedBoard("blocked", "after a blocked heartbeat");
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "blocked",
            "the registry agrees"
          );
          await act(ctx, "agent_work", {
            action: "heartbeat",
            agentId: author.agentId,
            status: "working",
            taskId: String(first.number),
            progress: 70,
          });
          await claimedBoard("in_progress", "after a working heartbeat");
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "working",
            "the registry agrees"
          );
          // needs_review is not a heartbeat status: handing over is submit_for_review.
          const refused = outcome(
            await send(ctx, "agent_work", {
              action: "heartbeat",
              agentId: author.agentId,
              status: "needs_review",
              taskId: String(first.number),
            })
          );
          j.expect(!refused.ok, "a needs_review heartbeat must be refused");
        }
      );

      await j.step(
        "the strict gates: no completing around the review, no review without a closing PR",
        async () => {
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "complete_task",
              agentId: author.agentId,
              taskId: String(first.number),
              summary: "journey: skip the review",
              autoCheckoutNext: false,
            },
            "REVIEW_REQUIRED"
          );
          await expectRefusal(
            ctx,
            "agent_work",
            { action: "submit_for_review", agentId: author.agentId, taskId: String(first.number) },
            "PR_REQUIRED"
          );
          expectCode(
            await submitWorkProductRaw(ctx, author, first.number, { noPrReason: "no PR needed" }),
            "PR_REQUIRED"
          );
          const stranger = await openPullRequest(ctx, JOURNEY, first.number, "no-link", {
            closes: false,
          });
          expectCode(
            await submitWorkProductRaw(ctx, author, first.number, { prNumber: stranger.prNumber }),
            "PR_NOT_LINKED"
          );
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "submit_work_product",
              agentId: rival.agentId,
              taskId: String(first.number),
              prNumber: stranger.prNumber,
              commitShas: [],
              filesChanged: [],
              summary: "journey: not mine",
            },
            "NOT_TASK_OWNER"
          );
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(first.number),
          });
          j.expect(
            String(issue.status).toLowerCase() !== "closed",
            "no refused call may close the issue"
          );
          await claimedBoard("in_progress", "after the refusals");
        }
      );

      const pr = await j.step("a PR that closes the issue is created through the API", () =>
        openPullRequest(ctx, JOURNEY, first.number, "delivery")
      );
      j.expect(pr, "the PR could not be created");

      await j.step(
        "hand over: the work product names the PR, submit_for_review puts the board in review",
        async () => {
          const product = await submitWorkProduct(ctx, author, first.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
            testsPassed: 4,
            testsFailed: 1,
          });
          j.equal(product.prNumber, pr.prNumber, "the product records the PR");
          // Submitting a product does not move the board: only the review submission does.
          await claimedBoard("in_progress", "after submit_work_product");
          await act(ctx, "agent_work", {
            action: "submit_for_review",
            agentId: author.agentId,
            taskId: String(first.number),
            summary: "Limit enforced; one flaky test pending",
          });
          await claimedBoard("review", "after submit_for_review");
          j.equal(
            (await agentRecord(ctx, author.agentId))?.status,
            "needs_review",
            "the author waits"
          );
          const status = dataOf(
            await act(ctx, "agent_work", {
              action: "check_work_status",
              taskId: String(first.number),
            }),
            "check_work_status"
          );
          j.expect(
            JSON.stringify(status).includes(String(pr.prNumber)),
            "check_work_status names the PR"
          );
        }
      );

      await j.step(
        "review claim: the board keeps `review`, the worker pool cannot take the item, the author cannot approve",
        async () => {
          const claim = dataOf(
            await act(ctx, "agent_work", {
              action: "checkout_task",
              agentId: reviewer.agentId,
              projectId,
              reviewQueue: true,
              issueNumber: first.number,
            }),
            "review checkout"
          );
          held.push({ agentId: reviewer.agentId, taskId: String(claim.issueNumber) });
          j.equal(claim.issueNumber, first.number, "the reviewer receives the submitted task");
          const state = await claimedBoard("review", "after the reviewer's claim");
          j.expect(
            typeof state.claimedBy === "string" && state.claimedBy.includes(reviewer.agentId),
            `the board names the reviewer as claimant: ${String(state.claimedBy)}`
          );
          const poolTry = outcome(await send(ctx, "agent_work", claimArgs(rival.agentId)));
          j.expect(
            !poolTry.ok && poolTry.code === "NO_TASK_AVAILABLE",
            `the pool must not offer the item in review (the other task is blocked): ok=${poolTry.ok} [${poolTry.code}] ${JSON.stringify(poolTry.data).slice(0, 200)}`
          );
          await expectRefusal(
            ctx,
            "agent_work",
            { action: "approve_task", reviewerId: author.agentId, taskId: String(first.number) },
            "SELF_REVIEW"
          );
          const verdict = dataOf(
            await act(ctx, "agent_work", {
              action: "validate_work_product",
              taskId: String(first.number),
            }),
            "validate_work_product"
          );
          j.expect(
            verdict.valid === false || verdict.recommendation !== "approve",
            `a product with a failing test must not be recommended for approval: ${JSON.stringify(verdict).slice(0, 300)}`
          );
        }
      );

      let rejectNext: NextAction[] = [];
      await j.step(
        "reject: feedback lands on the issue and hands the task back to its author",
        async () => {
          const rejected = await act(ctx, "agent_work", {
            action: "reject_task",
            reviewerId: reviewer.agentId,
            taskId: String(first.number),
            feedback: FEEDBACK,
          });
          held.length = 0;
          rejectNext = rejected.nextActions;
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(first.number),
          });
          j.expect(String(issue.status).toLowerCase() !== "closed", "a rejected task stays open");
          const comments = (
            await listAll(ctx, "manage_issues", {
              action: "list_comments",
              issueNumber: first.number,
              view: "detail",
            })
          ).items;
          j.expect(
            comments.some((c) => typeof c.body === "string" && c.body.includes(FEEDBACK)),
            "the feedback must be on the issue"
          );
          const board = await boardState(ctx, projectId, first);
          j.expect(
            board.status !== "review" && board.claimedBy === undefined,
            `after a rejection the board must not show review or a claimant: ${JSON.stringify(board)}`
          );
          const next = rejectNext.find(
            (a) => a.tool === "agent_work" && a.args.action === "checkout_task"
          );
          j.expect(
            next !== undefined &&
              next.args.issueNumber === first.number &&
              next.args.agentId === author.agentId,
            `the rejection must offer the author a checkout of exactly #${first.number}: ${JSON.stringify(rejectNext)}`
          );
        }
      );

      await j.step(
        "rework hold: a rival cannot take the rejected task, the author can, with the reasons",
        async () => {
          const rivalTry = outcome(await send(ctx, "agent_work", claimArgs(rival.agentId)));
          j.expect(
            !rivalTry.ok && rivalTry.code === "NO_TASK_AVAILABLE",
            `the rejected task is held for its author: ok=${rivalTry.ok} [${rivalTry.code}]`
          );
          const next = rejectNext.find(
            (a) => a.tool === "agent_work" && a.args.action === "checkout_task"
          );
          j.expect(next !== undefined, "no checkout offered");
          if (!next) return;
          const claim = dataOf(
            await act(ctx, next.tool, { ...next.args, projectId }),
            "rework checkout"
          );
          held.push({ agentId: author.agentId, taskId: String(first.number) });
          j.equal(claim.issueNumber, first.number, "the author gets the task back");
          const feedback = rec(claim.reworkFeedback, "reworkFeedback");
          j.expect(
            typeof feedback.body === "string" && feedback.body.includes(FEEDBACK),
            `the author is told why: ${JSON.stringify(feedback)}`
          );
          await claimedBoard("in_progress", "after the rework checkout");
        }
      );

      await j.step(
        "rework is reviewed again: resubmit, re-review, approve closes the issue, the PR stays open",
        async () => {
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "complete_task",
              agentId: author.agentId,
              taskId: String(first.number),
              summary: "journey: rework done, skip the review",
              autoCheckoutNext: false,
            },
            "REVIEW_REQUIRED"
          );
          await submitWorkProduct(ctx, author, first.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
            testsPassed: 5,
            testsFailed: 0,
            summary: "Rework: over-limit test added",
          });
          await act(ctx, "agent_work", {
            action: "submit_for_review",
            agentId: author.agentId,
            taskId: String(first.number),
          });
          const claim = dataOf(
            await act(ctx, "agent_work", {
              action: "checkout_task",
              agentId: reviewer.agentId,
              projectId,
              reviewQueue: true,
              issueNumber: first.number,
            }),
            "re-review checkout"
          );
          held.push({ agentId: reviewer.agentId, taskId: String(claim.issueNumber) });
          j.equal(claim.issueNumber, first.number, "the reworked task is back in the review queue");
          await act(ctx, "agent_work", {
            action: "approve_task",
            reviewerId: reviewer.agentId,
            taskId: String(first.number),
            summary: "Over-limit case covered",
          });
          held.length = 0;
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(first.number),
          });
          j.equal(String(issue.status).toLowerCase(), "closed", "approval closes the issue");
          for (const who of [author, reviewer]) {
            const record = await agentRecord(ctx, who.agentId);
            j.expect(
              record?.currentTaskId === undefined || record.currentTaskId === null,
              `${who.name} still holds ${String(record?.currentTaskId)}`
            );
            j.equal(record?.status, "idle", `${who.name} is free`);
          }
          const pull = await entity(ctx, "manage_prs", { action: "get", pullNumber: pr.prNumber });
          j.equal(pull.merged, false, "approve_task does not merge the PR");
          j.equal(pull.state, "open", "the PR stays open");
        }
      );

      await j.step(
        "done unblocks the next: the dependent task is handed to the rival",
        async () => {
          // Dependency state is eventually consistent; a refused checkout claims nothing.
          const next = await (async () => {
            for (let i = 0; i < 6; i++) {
              const tried = outcome(await send(ctx, "agent_work", claimArgs(rival.agentId)));
              if (tried.ok) return tried;
              await sleep(5_000);
            }
            return outcome(await send(ctx, "agent_work", claimArgs(rival.agentId)));
          })();
          j.expect(
            next.ok,
            `closing #${first.number} must unblock #${second.number}: [${next.code}] ${next.message}`
          );
          if (!next.ok) return;
          held.push({ agentId: rival.agentId, taskId: String(second.number) });
          j.equal(
            dataOf(next, "unblocked checkout").issueNumber,
            second.number,
            "the dependent task is claimed"
          );
          const stored = dataOf(
            await act(ctx, "ai_generate", { action: "get_prd", prd: String(prd.number) }),
            "get_prd"
          );
          const summary = isRecord(stored.taskSummary) ? (stored.taskSummary as Json) : {};
          ctx.log(`PRD #${prd.number} task summary: ${JSON.stringify(summary)}`);
        }
      );
    } finally {
      await j.step("teardown: release claims, deregister agents, close the fixtures", async () => {
        await teardown(ctx, held, agentIds, issueNumbers);
      });
    }
  },
});
