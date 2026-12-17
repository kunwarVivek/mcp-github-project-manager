import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import {
  type AgentHandle,
  act,
  addToProject,
  agentRecord,
  arr,
  boardState,
  boardStatusIs,
  bodyWithCriteria,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
  expectRefusal,
  handOverForReview,
  insightAbout,
  insightItems,
  int,
  listAll,
  outcome,
  rec,
  registerAgent,
  send,
  str,
  type TaskFixture,
  teardown,
} from "./support";

const JOURNEY = "fleet-claims";

/**
 * Role: orchestrator, steering a fleet on a shared board. Each phase stages its own tasks under
 * its own label (the pool is repo-wide and the seed board holds other work), then reads the
 * result back from the registry, the board and the insights, never from the call's success:
 *
 *  A. a race for one task has exactly one winner and the board holder is the registry holder
 *  B. an orphan board claim is previewed, then released; a live holder's claim is refused CLAIM_HELD
 *  C. a reviewer's release keeps the item in review, out of the worker pool (review_pending raised)
 *  D. assignment never offers a blocked issue (blocked_chain names its root)
 *  E. converge_project twice leaves one Fix subtask
 *  F. a subagent spends its root's budget, and the exhausted budget is raised per role
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "orchestrator",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];

    const phaseLabel = (phase: string) => `journey:${JOURNEY}-${phase}-${ctx.runId}`;
    const pool = (phase: string, agentId: string) => ({
      action: "checkout_task",
      agentId,
      projectId,
      labels: [phaseLabel(phase)],
      strategy: "oldest_first",
    });
    // Pinned to the journey's own task: other journeys' submissions share the review queue.
    const reviewQueue = (agentId: string, issueNumber: number) => ({
      action: "checkout_task",
      agentId,
      projectId,
      reviewQueue: true,
      issueNumber,
    });
    const mkTask = async (phase: string, step: string, title: string): Promise<TaskFixture> => {
      const issue = await createIssue(
        ctx,
        JOURNEY,
        `${phase}-${step}`,
        title,
        bodyWithCriteria("Fleet journey fixture."),
        [phaseLabel(phase)]
      );
      issueNumbers.push(issue.number);
      const [item] = await addToProject(ctx, JOURNEY, [issue]);
      if (!item) throw new Error(`#${issue.number} was not added to the project`);
      return item;
    };

    try {
      const fleet = await j.step(
        "setup: three engineers, two reviewers, a label per phase",
        async () => {
          for (const phase of ["race", "orphan", "review", "assign", "converge"]) {
            await ensureLabel(
              ctx,
              phaseLabel(phase),
              `Seed journey ${JOURNEY} ${phase}, run ${ctx.runId}`
            );
          }
          const a1 = await registerAgent(ctx, JOURNEY, "eng-1", "engineer");
          const a2 = await registerAgent(ctx, JOURNEY, "eng-2", "engineer");
          const a3 = await registerAgent(ctx, JOURNEY, "eng-3", "engineer");
          const rev1 = await registerAgent(ctx, JOURNEY, "rev-1", "reviewer");
          const rev2 = await registerAgent(ctx, JOURNEY, "rev-2", "reviewer");
          agentIds.push(a1.agentId, a2.agentId, a3.agentId, rev1.agentId, rev2.agentId);
          return { a1, a2, a3, rev1, rev2 };
        }
      );
      j.expect(fleet, "setup failed; the fleet cannot be steered");
      const { a1, a2, a3, rev1, rev2 } = fleet;

      // ---- A: the race -------------------------------------------------------
      const race = await j.step("A. fixture: one task in its own pool", () =>
        mkTask("race", "task", "Fleet task: refund race")
      );
      j.expect(race, "the race fixture was not created");

      await j.step(
        "A. three agents claim one task at once: exactly one wins, the board holder is the registry holder",
        async () => {
          const attempts = await Promise.all(
            [a1, a2, a3].map(async (agent) => ({
              agent,
              result: outcome(await send(ctx, "agent_work", pool("race", agent.agentId))),
            }))
          );
          const winners = attempts.filter((a) => a.result.ok);
          j.equal(winners.length, 1, "exactly one claim must win");
          for (const { agent, result } of attempts) {
            if (result.ok) continue;
            j.expect(
              result.code === "CLAIM_CONFLICT" || result.code === "NO_TASK_AVAILABLE",
              `${agent.name}: a lost race is CLAIM_CONFLICT or NO_TASK_AVAILABLE, got [${result.code}] ${result.message}`
            );
          }
          const winner = winners[0]?.agent;
          j.expect(winner, "no winner");
          if (!winner) return;
          held.push({ agentId: winner.agentId, taskId: String(race.number) });

          const holders: string[] = [];
          for (const agent of [a1, a2, a3]) {
            const record = await agentRecord(ctx, agent.agentId);
            if (record?.currentTaskId === String(race.number)) holders.push(agent.agentId);
            else
              j.expect(
                record?.currentTaskId === undefined || record.currentTaskId === null,
                `${agent.name} lost the race yet shows ${String(record?.currentTaskId)}`
              );
          }
          j.equal(holders, [winner.agentId], "the registry has one holder: the winner");
          const board = await boardStatusIs(ctx, projectId, race, "in_progress");
          j.expect(
            typeof board.claimedBy === "string" && board.claimedBy.includes(winner.agentId),
            `the board holder (${String(board.claimedBy)}) must be the registry holder ${winner.agentId}`
          );
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: winner.agentId,
            taskId: String(race.number),
            reason: "journey: race finished",
          });
          held.length = 0;
          const after = await boardStatusIs(ctx, projectId, race, "unclaimed");
          j.equal(after.claimedBy, undefined, "release clears the board claim");
        }
      );

      // ---- B: orphan claim ---------------------------------------------------
      await j.step(
        "B. an orphan board claim is previewed (nothing changes), then released; a live holder's claim is refused CLAIM_HELD",
        async () => {
          const fields = await listAll(ctx, "manage_project", { action: "list_fields", projectId });
          const claimField = fields.items.find((f) => f.name === "agent_claimed_by");
          j.expect(claimField, "the project has no agent_claimed_by field");
          if (!claimField) return;
          const ghost = `ghost-${ctx.runId}`;
          await act(ctx, "manage_project", {
            action: "set_field_value",
            projectId,
            itemId: race.itemId,
            fieldId: str(claimField.id, "field id"),
            value: ghost,
          });
          const planted = await boardState(ctx, projectId, race);
          j.expect(
            planted.claimedBy === ghost,
            `the orphan claim was not planted on the board: ${JSON.stringify(planted)}`
          );

          const preview = await act(ctx, "agent_manage", {
            action: "release_claim",
            taskId: String(race.number),
            projectId,
            dryRun: true,
          });
          j.expect(
            JSON.stringify(preview.data).includes(ghost) ||
              arr(rec(preview.data, "preview").released, "released").length > 0,
            `the preview must list the orphan claim: ${JSON.stringify(preview.data).slice(0, 300)}`
          );
          j.equal(
            (await boardState(ctx, projectId, race)).claimedBy,
            ghost,
            "a dry run must not free the claim"
          );
          await act(ctx, "agent_manage", {
            action: "release_claim",
            taskId: String(race.number),
            projectId,
          });
          const freed = await boardState(ctx, projectId, race);
          j.equal(freed.claimedBy, undefined, "the orphan claim is gone from the board");

          const claim = dataOf(await act(ctx, "agent_work", pool("race", a1.agentId)), "checkout");
          held.push({ agentId: a1.agentId, taskId: String(race.number) });
          j.equal(claim.issueNumber, race.number, "the freed task is claimable again");
          const refused = await expectRefusal(
            ctx,
            "agent_manage",
            { action: "release_claim", taskId: String(race.number), projectId },
            "CLAIM_HELD"
          );
          j.expect(
            refused.message.includes(a1.agentId) ||
              refused.message.includes(a1.name) ||
              /holds/i.test(refused.message),
            `CLAIM_HELD must say who holds it: "${refused.message}"`
          );
          const still = await agentRecord(ctx, a1.agentId);
          j.equal(still?.currentTaskId, String(race.number), "the live holder kept the claim");
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: a1.agentId,
            taskId: String(race.number),
            reason: "journey: orphan phase finished",
          });
          held.length = 0;
        }
      );

      // ---- C: reviewer release keeps review ----------------------------------
      const review = await j.step(
        "C. fixture: a task submitted for review with a linked PR",
        async () => {
          const task = await mkTask("review", "task", "Fleet task: refund audit trail");
          const claim = dataOf(
            await act(ctx, "agent_work", pool("review", a1.agentId)),
            "checkout"
          );
          j.equal(claim.issueNumber, task.number, "the author claims the fixture");
          held.push({ agentId: a1.agentId, taskId: String(task.number) });
          const pr = await openPullRequest(ctx, JOURNEY, task.number, "review");
          await handOverForReview(ctx, a1, task.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
          });
          await boardStatusIs(ctx, projectId, task, "review");
          return task;
        }
      );
      j.expect(review, "the review fixture was not created");

      await j.step(
        "C. the reviewer role is told work awaits it (review_pending, with the task)",
        async () => {
          const items = await insightItems(ctx, projectId, {
            role: "reviewer",
            types: ["review_pending"],
          });
          const pending = items.find((i) => i.type === "review_pending");
          j.expect(pending, "no review_pending insight although a task awaits review");
          if (!pending) return;
          j.equal(
            rec(pending.subject, "subject").ref,
            projectId,
            "review_pending is about the project"
          );
          const related = arr(pending.relatedSubjects, "relatedSubjects").map(
            (s) => rec(s, "related").ref
          );
          j.expect(
            related.includes(`#${review.number}`),
            `review_pending must name #${review.number}, names ${JSON.stringify(related)}`
          );
          j.expect(
            arr(pending.roles, "roles").includes("reviewer"),
            "it is addressed to the reviewer role"
          );
        }
      );

      await j.step(
        "C. a reviewer who claims and releases keeps the item in review, out of the worker pool, claimable by the next reviewer",
        async () => {
          const claim = dataOf(
            await act(ctx, "agent_work", reviewQueue(rev1.agentId, review.number)),
            "review checkout"
          );
          held.push({ agentId: rev1.agentId, taskId: String(claim.issueNumber) });
          j.equal(claim.issueNumber, review.number, "the reviewer receives the task");
          const claimed = await boardStatusIs(ctx, projectId, review, "review");
          j.expect(
            typeof claimed.claimedBy === "string" && claimed.claimedBy.includes(rev1.agentId),
            `the board names the reviewer: ${String(claimed.claimedBy)}`
          );
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: rev1.agentId,
            taskId: String(review.number),
            reason: "journey: reviewer steps back",
          });
          held.length = 0;
          held.push({ agentId: a1.agentId, taskId: String(review.number) });
          const released = await boardStatusIs(ctx, projectId, review, "review");
          j.equal(released.claimedBy, undefined, "the reviewer's claim is gone from the board");
          j.equal((await agentRecord(ctx, rev1.agentId))?.status, "idle", "the reviewer is free");
          const worker = outcome(await send(ctx, "agent_work", pool("review", a2.agentId)));
          j.expect(
            !worker.ok && worker.code === "NO_TASK_AVAILABLE",
            `the released review item must not re-enter the worker pool: ok=${worker.ok} [${worker.code}]`
          );
          const next = dataOf(
            await act(ctx, "agent_work", reviewQueue(rev2.agentId, review.number)),
            "second reviewer"
          );
          held.push({ agentId: rev2.agentId, taskId: String(next.issueNumber) });
          j.equal(next.issueNumber, review.number, "the next reviewer gets the same item");
          await act(ctx, "agent_work", {
            action: "approve_task",
            reviewerId: rev2.agentId,
            taskId: String(review.number),
            summary: "Audit trail covered",
          });
          held.length = 0;
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(review.number),
          });
          j.equal(String(issue.status).toLowerCase(), "closed", "the approval closes the issue");
        }
      );

      // ---- D: assignment never offers a blocked issue ------------------------
      const assign = await j.step(
        "D. fixture: a blocked task (open blocker) and a free task",
        async () => {
          const blocker = await createIssue(
            ctx,
            JOURNEY,
            "assign-blocker",
            "Fleet blocker: legal sign-off",
            "Open until legal signs.",
            []
          );
          issueNumbers.push(blocker.number);
          const free = await mkTask("assign", "free", "Fleet task: refund status endpoint");
          const blocked = await mkTask("assign", "blocked", "Fleet task: refund ledger posting");
          await act(ctx, "manage_issues", {
            action: "add_blocker",
            issueId: String(blocked.number),
            blockingIssueId: String(blocker.number),
          });
          return { blocker, free, blocked };
        }
      );
      j.expect(assign, "the assignment fixtures were not created");

      await j.step(
        "D. blocked_chain names the blocker as the root, addressed to the PM",
        async () => {
          const ref = `#${assign.blocker.number}`;
          // Three or more blocked chains are folded into one row (`group`: count and the top three
          // roots), so the new root is either its own row or one of the group's members.
          const folded = (i: Json) =>
            isRecord(i.group) && typeof i.group.count === "number" && i.group.count >= 3;
          const raised = (found: Json[]) =>
            insightAbout(found, "blocked_chain", ref) !== undefined ||
            found.some((i) => i.type === "blocked_chain" && folded(i));
          // The board's copy of a blocker edge lags the write by a few seconds.
          const items = await pollUntil(
            "blocked_chain names the new root",
            () => insightItems(ctx, projectId, { role: "pm", types: ["blocked_chain"] }),
            raised,
            { timeoutMs: 40_000 }
          ).catch(async () =>
            insightItems(ctx, projectId, { role: "pm", types: ["blocked_chain"] })
          );
          const hit = insightAbout(items, "blocked_chain", ref);
          j.expect(
            hit !== undefined || raised(items),
            `blocked_chain must name ${ref} as the root (or fold it into a group of 3+ chains), raised ${JSON.stringify(items.map((i) => [rec(i.subject, "s").ref, i.group]))}`
          );
          if (!hit) return;
          const related = arr(hit.relatedSubjects, "related").map((s) => rec(s, "s").ref);
          j.expect(
            related.includes(`#${assign.blocked.number}`),
            "the waiting task is listed under the root"
          );
        }
      );

      await j.step(
        "D. smart_assign and rebalance_workload (previews) never assign the blocked task; assign_task refuses it, takes the free one",
        async () => {
          const smart = dataOf(
            await act(ctx, "agent_manage", {
              action: "smart_assign",
              projectId,
              agentIds: [a3.agentId],
              maxAssignments: 3,
              dryRun: true,
            }),
            "smart_assign dry run"
          );
          const planned = arr(smart.assignments, "assignments").map(
            (a) => rec(a, "assignment").issueNumber
          );
          j.expect(
            !planned.includes(assign.blocked.number),
            `smart_assign planned blocked #${assign.blocked.number}: ${JSON.stringify(planned)}`
          );
          const skipped = arr(smart.skippedIssues, "skippedIssues").map((s) => rec(s, "skipped"));
          const why = skipped.find((s) => s.issueNumber === assign.blocked.number);
          j.expect(
            why !== undefined && why.reason === "blocked",
            `smart_assign must report #${assign.blocked.number} as skipped (blocked), reported ${JSON.stringify(skipped).slice(0, 300)}`
          );
          const rebalance = dataOf(
            await act(ctx, "agent_manage", {
              action: "rebalance_workload",
              projectId,
              agentIds: [a3.agentId],
              maxAssignments: 3,
              dryRun: true,
            }),
            "rebalance dry run"
          );
          const rebalanced = arr(rebalance.assignments, "assignments").map(
            (a) => rec(a, "assignment").issueNumber
          );
          j.expect(
            !rebalanced.includes(assign.blocked.number),
            `rebalance_workload planned blocked #${assign.blocked.number}: ${JSON.stringify(rebalanced)}`
          );
          j.equal((await agentRecord(ctx, a3.agentId))?.status, "idle", "previews claimed nothing");

          await expectRefusal(
            ctx,
            "agent_manage",
            {
              action: "assign_task",
              agentId: a3.agentId,
              projectId,
              taskId: String(assign.blocked.number),
            },
            "TASK_BLOCKED"
          );
          const given = dataOf(
            await act(ctx, "agent_manage", {
              action: "assign_task",
              agentId: a3.agentId,
              projectId,
              taskId: String(assign.free.number),
            }),
            "assign_task"
          );
          held.push({ agentId: a3.agentId, taskId: String(assign.free.number) });
          j.equal(given.issueNumber, assign.free.number, "the free task is assigned");
          const board = await boardStatusIs(ctx, projectId, assign.free, "in_progress");
          j.expect(
            typeof board.claimedBy === "string" && board.claimedBy.includes(a3.agentId),
            `the board shows the assignee: ${String(board.claimedBy)}`
          );
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: a3.agentId,
            taskId: String(assign.free.number),
            reason: "journey: assignment phase finished",
          });
          held.length = 0;
        }
      );

      // ---- E: convergence is idempotent ---------------------------------------
      const converge = await j.step("E. fixture: a task in review whose tests fail", async () => {
        const task = await mkTask("converge", "task", "Fleet task: refund reconciliation");
        const claim = dataOf(
          await act(ctx, "agent_work", pool("converge", a1.agentId)),
          "checkout"
        );
        j.equal(claim.issueNumber, task.number, "the author claims the fixture");
        held.push({ agentId: a1.agentId, taskId: String(task.number) });
        const pr = await openPullRequest(ctx, JOURNEY, task.number, "converge");
        await handOverForReview(ctx, a1, task.number, {
          prNumber: pr.prNumber,
          branch: pr.branch,
          testsPassed: 3,
          testsFailed: 2,
        });
        await boardStatusIs(ctx, projectId, task, "review");
        return task;
      });
      j.expect(converge, "the convergence fixture was not created");

      await j.step(
        "E. converge_project: a dry run writes nothing; the real run and a second run leave exactly one Fix subtask",
        async () => {
          const run = async (dryRun: boolean) => {
            const reply = outcome(
              await send(ctx, "agent_manage", {
                action: "converge_project",
                projectId,
                reviewerId: rev1.agentId,
                dryRun,
              })
            );
            j.expect(
              reply.ok,
              `converge_project (dryRun=${dryRun}) failed [${reply.code}]: ${reply.message}`
            );
            return rec(reply.data, "converge report");
          };
          // The Fix subtask is an issue that blocks its parent (it is not a native sub-issue).
          const subs = async () =>
            (
              await listAll(ctx, "manage_issues", {
                action: "list_dependencies",
                issueId: String(converge.number),
                dependencyDirection: "blocked_by",
              })
            ).items;

          const dry = await run(true);
          const dryRejected = arr(dry.rejected, "rejected").map((r) => rec(r, "rejected").issue);
          j.expect(
            dryRejected.includes(converge.number),
            `the dry run must plan to reject #${converge.number}: ${JSON.stringify(dryRejected)}`
          );
          j.equal(
            arr(dry.approved, "approved").length,
            0,
            "nothing else on the board may be approved"
          );
          j.equal((await subs()).length, 0, "a dry run creates no Fix subtask");
          j.equal(
            (await boardState(ctx, projectId, converge)).status,
            "review",
            "a dry run leaves the board alone"
          );

          const first = await run(false);
          j.expect(
            arr(first.rejected, "rejected").some(
              (r) => rec(r, "rejected").issue === converge.number
            ),
            `the real run must reject #${converge.number}`
          );
          const created = arr(first.decomposed, "decomposed")
            .map((d) => rec(d, "decomposed"))
            .find((d) => d.parent === converge.number);
          j.expect(created, `no Fix subtask was reported for #${converge.number}`);
          const afterFirst = await subs();
          j.equal(afterFirst.length, 1, "exactly one Fix subtask exists after the first run");
          for (const n of arr(created?.subtasks, "subtasks"))
            issueNumbers.push(int(n, "subtask number"));
          held.length = 0;

          const second = await run(false);
          j.expect(
            !arr(second.rejected, "rejected").some(
              (r) => rec(r, "rejected").issue === converge.number
            ),
            `a second run must not reject #${converge.number} again`
          );
          const afterSecond = await subs();
          j.equal(afterSecond.length, 1, "the second run creates no second Fix subtask");
          j.expect(
            afterSecond[0]?.blockingIssueNumber === afterFirst[0]?.blockingIssueNumber,
            "the second run reuses the same Fix subtask"
          );
        }
      );

      // ---- F: subagent budget roll-up ----------------------------------------
      await j.step(
        "F. a subagent spends its root's budget; burn risk reaches the worker role scoped to its agent; exhaustion is raised and refused",
        async () => {
          const parent: AgentHandle = await registerAgent(ctx, JOURNEY, "budget-root", "engineer", {
            budgetTokens: 50_000,
          });
          agentIds.push(parent.agentId);
          const sub = dataOf(
            await act(ctx, "agent_work", {
              action: "register",
              name: `${JOURNEY}-budget-sub-${ctx.runId}`,
              role: "engineer",
              runtime: "claude-code",
              capabilities: ["typescript"],
              parentAgentId: parent.agentId,
            }),
            "register subagent"
          );
          const subId = str(sub.id, "subagent id");

          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: subId,
            tokensUsed: 42_000,
          });
          const rootView = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: parent.agentId }),
            "root budget"
          );
          const subView = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: subId }),
            "sub budget"
          );
          j.equal(rootView.usedTokens, 42_000, "the root's budget shows what the subagent spent");
          j.equal(subView.usedTokens, 42_000, "the subagent shows its root's budget");
          j.equal(subView.totalTokens, 50_000, "the subagent has no budget of its own");

          const burn = await insightItems(ctx, projectId, {
            role: "worker",
            agentId: parent.agentId,
            types: ["budget_burn_risk"],
          });
          j.expect(
            insightAbout(burn, "budget_burn_risk", parent.agentId) !== undefined,
            `the worker digest scoped to ${parent.name} must carry its burn risk, carries ${JSON.stringify(burn.map((i) => i.type))}`
          );
          const other = await insightItems(ctx, projectId, {
            role: "worker",
            agentId: a2.agentId,
            types: ["budget_burn_risk"],
          });
          j.expect(
            insightAbout(other, "budget_burn_risk", parent.agentId) === undefined,
            "another worker's digest must not carry this agent's budget insight"
          );

          await act(ctx, "agent_manage", {
            action: "record_usage",
            agentId: subId,
            tokensUsed: 8_000,
          });
          const spent = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: parent.agentId }),
            "root budget"
          );
          j.equal(spent.isExhausted, true, "the root's budget is exhausted by its subagent");
          const subView2 = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: subId }),
            "sub budget"
          );
          j.equal(subView2.isExhausted, true, "the subagent sees its root's exhausted budget");
          for (const who of [parent.agentId]) {
            const refused = await expectRefusal(
              ctx,
              "agent_work",
              pool("race", who),
              "BUDGET_EXHAUSTED"
            );
            j.expect(
              /set_budget/.test(refused.message),
              `the refusal must name set_budget: "${refused.message}"`
            );
          }

          const raised = await insightItems(ctx, projectId, {
            role: "orchestrator",
            types: ["budget_exhausted"],
          });
          const hit = insightAbout(raised, "budget_exhausted", parent.agentId);
          j.expect(hit, `budget_exhausted must be raised for ${parent.agentId}`);
          if (!hit) return;
          const roles = arr(hit.roles, "roles");
          for (const role of ["orchestrator", "em", "pm"]) {
            j.expect(
              roles.includes(role),
              `budget_exhausted must address ${role}, addresses ${JSON.stringify(roles)}`
            );
          }

          // Acknowledgement is per role: the EM's ack hides it from the EM only.
          const id = str(hit.id, "insight id");
          await expectRefusal(
            ctx,
            "insights",
            { action: "ack", projectId, insightId: id, role: "reviewer" },
            "INSIGHT_NOT_FOR_ROLE"
          );
          await act(ctx, "insights", {
            action: "ack",
            projectId,
            insightId: id,
            role: "em",
            note: `seed ${ctx.runId}`,
          });
          const stillOrchestrator = await insightItems(ctx, projectId, {
            role: "orchestrator",
            types: ["budget_exhausted"],
          });
          const stillPm = await insightItems(ctx, projectId, {
            role: "pm",
            types: ["budget_exhausted"],
          });
          const em = await insightItems(ctx, projectId, {
            role: "em",
            types: ["budget_exhausted"],
          });
          j.expect(
            insightAbout(em, "budget_exhausted", parent.agentId) === undefined,
            "the EM's ack hides it from the EM"
          );
          j.expect(
            insightAbout(stillOrchestrator, "budget_exhausted", parent.agentId) !== undefined &&
              insightAbout(stillPm, "budget_exhausted", parent.agentId) !== undefined,
            "the EM's ack must not hide it from the orchestrator or the PM"
          );

          // The fix the refusal names works, and clears the insight.
          const restored = dataOf(
            await act(ctx, "agent_manage", {
              action: "set_budget",
              agentId: parent.agentId,
              totalTokens: 1_000_000,
            }),
            "set_budget"
          );
          j.equal(restored.isExhausted, false, "raising the budget lifts the exhaustion");
          j.equal(
            (await agentRecord(ctx, parent.agentId))?.status,
            "idle",
            "the agent is idle again, not budget_exhausted"
          );
        }
      );

      // Registry check of the whole run: nobody of this journey still holds a task.
      await j.step("every claim of this journey is released", async () => {
        for (const agent of [a1, a2, a3, rev1, rev2]) {
          const record = await agentRecord(ctx, agent.agentId);
          j.expect(
            isRecord(record) &&
              (record.currentTaskId === undefined || record.currentTaskId === null),
            `${agent.name} still holds ${String((record as Json | undefined)?.currentTaskId)}`
          );
        }
      });
    } finally {
      await j.step("teardown: release claims, deregister agents, close the fixtures", async () => {
        await teardown(ctx, held, agentIds, issueNumbers);
      });
    }
  },
});
