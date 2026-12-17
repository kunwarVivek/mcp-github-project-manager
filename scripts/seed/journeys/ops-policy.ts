import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { guardPolicy, type PolicyGuard, STALE_LIMIT_MINUTES } from "../runtime/policy";
import { sleep } from "../runtime/util";
import { need } from "../state";
import {
  act,
  addToProject,
  agentRecord,
  arr,
  boardStatusIs,
  bodyWithCriteria,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
  expectRefusal,
  insightCovering,
  insightItems,
  listAll,
  outcome,
  rec,
  registerAgent,
  send,
  submitWorkProductRaw,
  teardown,
} from "./support";

const JOURNEY = "ops-policy";
/** Engineers count as stale after this many minutes of silence while the policy override is in force. */
const ENGINEER_LIMIT_MINUTES = STALE_LIMIT_MINUTES;
const SILENT_MS = 20_000;

interface TeamPolicy {
  perRoleEngineer: number | undefined;
  requireReview: boolean;
  requireLinkedPr: boolean;
}

/** The `update_policy` fields that put the policy back to what was read. */
function restoreFields(original: TeamPolicy): Record<string, unknown> {
  return {
    stale: { perRole: { engineer: original.perRoleEngineer ?? null } },
    workLoop: {
      requireReview: original.requireReview,
      requireLinkedPr: original.requireLinkedPr,
    },
  };
}

function teamPolicy(report: Json): TeamPolicy {
  const stale = rec(rec(report.stale, "policy.stale").insightsAndBriefs, "insightsAndBriefs");
  const perRole = rec(stale.perRole, "perRole");
  const workLoop = rec(rec(report.team, "policy.team").workLoop, "workLoop");
  const engineer = perRole.engineer;
  return {
    perRoleEngineer: typeof engineer === "number" ? engineer : undefined,
    requireReview: workLoop.requireReview === true,
    requireLinkedPr: workLoop.requireLinkedPr === true,
  };
}

/**
 * Role: engineering manager tuning the team's process policy. The policy lives on the registry
 * branch and every consumer reads it live: the reclaim sweep and the insights judge each agent by
 * its role's limit, and the work-loop gates (review, linked PR) switch with one call. The journey
 * changes the policy, observes the effect, and always restores what it found.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "em",
  needsDomains: ["labels-milestones", "project"],
  // update_policy changes the team-wide policy every lane's stale and budget views read.
  serial: true,
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const label = `journey:${JOURNEY}-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    let original: TeamPolicy | undefined;

    const readPolicy = async () => teamPolicy(await entity(ctx, "system", { action: "policy" }));
    let guard: PolicyGuard | undefined;
    /** `final`: the journey is done turning the policy, so the manifest restore is released too. */
    const restorePolicy = async (final = false) => {
      if (!original) return;
      const reply = await send(ctx, "system", {
        action: "update_policy",
        ...restoreFields(original),
      });
      if (final && !reply.isError) guard?.release();
    };

    try {
      const fx = await j.step(
        "setup: record the policy in force, two engineers each holding a task",
        async () => {
          original = await readPolicy();
          // Write-ahead: a kill before the teardown leaves the restore to `cleanup`.
          guard = guardPolicy(ctx.manifest, JOURNEY, restoreFields(original));
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          const slow = await registerAgent(ctx, JOURNEY, "slow", "engineer");
          const live = await registerAgent(ctx, JOURNEY, "live", "engineer");
          agentIds.push(slow.agentId, live.agentId);
          const mk = (step: string, title: string) =>
            createIssue(ctx, JOURNEY, step, title, bodyWithCriteria("Policy journey fixture."), [
              label,
            ]);
          const a = await mk("slow-task", "Policy task: refund export");
          const b = await mk("live-task", "Policy task: refund digest");
          const c = await mk("gate-task", "Policy task: refund notice");
          issueNumbers.push(a.number, b.number, c.number);
          const [slowTask, liveTask, gateTask] = await addToProject(ctx, JOURNEY, [a, b, c]);
          if (!slowTask || !liveTask || !gateTask)
            throw new Error("fixtures were not added to the project");

          const claim = async (who: typeof slow, task: typeof slowTask) => {
            const got = dataOf(
              await act(ctx, "agent_work", {
                action: "checkout_task",
                agentId: who.agentId,
                projectId,
                labels: [label],
                strategy: "oldest_first",
              }),
              `${who.name} checkout`
            );
            held.push({ agentId: who.agentId, taskId: String(got.issueNumber) });
            j.equal(got.issueNumber, task.number, `${who.name} claims its own fixture`);
          };
          await claim(slow, slowTask);
          await act(ctx, "agent_work", {
            action: "heartbeat",
            agentId: slow.agentId,
            status: "working",
            taskId: String(slowTask.number),
            progress: 10,
          });
          await claim(live, liveTask);
          return { slow, live, slowTask, liveTask, gateTask };
        }
      );
      j.expect(fx, "setup failed; the policy cannot be exercised");
      const { slow, live, slowTask, liveTask, gateTask } = fx;

      await j.step(
        "the strict review gate is the default policy (unless the team changed it)",
        async () => {
          j.expect(original, "the starting policy was not read");
          ctx.log(`policy in force at start: ${JSON.stringify(original)}`);
          const refused = outcome(await send(ctx, "system", { action: "update_policy" }));
          j.expect(!refused.ok, "an empty update_policy must be refused, not silently succeed");
          const bad = outcome(
            await send(ctx, "system", { action: "update_policy", stale: { defaultMinutes: -5 } })
          );
          j.expect(!bad.ok, "a non-positive threshold must be refused");
          j.equal(
            JSON.stringify(await readPolicy()),
            JSON.stringify(original),
            "refused updates change nothing"
          );
        }
      );

      const beat = (who: typeof live, task: typeof liveTask) =>
        act(ctx, "agent_work", {
          action: "heartbeat",
          agentId: who.agentId,
          status: "working",
          taskId: String(task.number),
          progress: 50,
        });

      await j.step(
        "a per-role limit is stored and read back; the engineer who went quiet is stale, the live one is not (reclaim dry run, role-aware)",
        async () => {
          const changed = await act(ctx, "system", {
            action: "update_policy",
            stale: { perRole: { engineer: ENGINEER_LIMIT_MINUTES } },
          });
          j.equal(
            teamPolicy(rec(changed.data, "update_policy data")).perRoleEngineer,
            ENGINEER_LIMIT_MINUTES,
            "update_policy returns the effective policy"
          );
          j.equal(
            (await readPolicy()).perRoleEngineer,
            ENGINEER_LIMIT_MINUTES,
            "a fresh read of the policy shows the stored limit"
          );
          await sleep(SILENT_MS);
          await beat(live, liveTask);

          // No staleAfterMinutes: each agent is judged by its role's limit in the policy.
          const preview = dataOf(
            await act(ctx, "agent_manage", {
              action: "reclaim_stale",
              agentIds: [slow.agentId, live.agentId],
              dryRun: true,
            }),
            "reclaim dry run"
          );
          const listed = arr(preview.details, "details").map((d) => rec(d, "detail"));
          j.expect(
            listed.some((d) => d.agentId === slow.agentId && d.taskId === String(slowTask.number)),
            `the quiet engineer's claim must be listed under the engineer limit: ${JSON.stringify(listed)}`
          );
          j.expect(
            !listed.some((d) => d.agentId === live.agentId),
            "the engineer who just heartbeated must not be listed"
          );

          const insights = await insightItems(ctx, projectId, {
            role: "orchestrator",
            types: ["agent_stale"],
          });
          j.expect(
            insightCovering(insights, "agent_stale", slow.agentId) !== undefined,
            `agent_stale must cover ${slow.agentId}, raised ${JSON.stringify(insights.map((i) => i.agentIds ?? rec(i.subject, "s").ref))}`
          );
          j.expect(
            insightCovering(insights, "agent_stale", live.agentId) === undefined,
            "the live engineer must not be raised as stale"
          );
          const hit = insightCovering(insights, "agent_stale", slow.agentId);
          if (hit) {
            const roles = arr(hit.roles, "roles");
            j.expect(
              roles.includes("orchestrator") && roles.includes("em"),
              `agent_stale addresses orchestrator and em, addresses ${JSON.stringify(roles)}`
            );
          }

          // The sweep honours the same policy and only the named agent.
          const swept = outcome(
            await send(ctx, "agent_manage", { action: "reclaim_stale", agentIds: [slow.agentId] })
          );
          j.expect(swept.ok, `reclaim_stale failed [${swept.code}]: ${swept.message}`);
          const record = await agentRecord(ctx, slow.agentId);
          j.expect(
            record?.currentTaskId === undefined || record.currentTaskId === null,
            `the reclaimed agent still holds ${String(record?.currentTaskId)}`
          );
          j.equal(record?.status, "offline", "the reclaimed agent is offline");
          held.splice(
            held.findIndex((h) => h.agentId === slow.agentId),
            1
          );
          j.equal(
            (await agentRecord(ctx, live.agentId))?.currentTaskId,
            String(liveTask.number),
            "the live engineer kept its claim"
          );
          await boardStatusIs(ctx, projectId, slowTask, "unclaimed");
        }
      );

      await j.step("restoring the role limit makes the same silence acceptable again", async () => {
        await act(ctx, "system", {
          action: "update_policy",
          stale: { perRole: { engineer: null } },
        });
        j.equal((await readPolicy()).perRoleEngineer, undefined, "the override is removed");
        await beat(live, liveTask);
        const insights = await insightItems(ctx, projectId, {
          role: "orchestrator",
          types: ["agent_stale"],
        });
        j.expect(
          insightCovering(insights, "agent_stale", live.agentId) === undefined,
          "back on the default limit the live engineer is not stale"
        );
      });

      await j.step(
        "requireLinkedPr off: a stated reason replaces the PR; back on, the same task cannot go to review without one",
        async () => {
          // The live engineer drops its first task and takes the gate task.
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: live.agentId,
            taskId: String(liveTask.number),
            reason: "journey: switching to the gate task",
          });
          held.splice(
            held.findIndex((h) => h.agentId === live.agentId),
            1
          );
          const got = dataOf(
            await act(ctx, "agent_work", {
              action: "checkout_task",
              agentId: live.agentId,
              projectId,
              labels: [label],
              strategy: "oldest_first",
              issueNumber: gateTask.number,
            }),
            "gate checkout"
          );
          held.push({ agentId: live.agentId, taskId: String(got.issueNumber) });
          j.equal(got.issueNumber, gateTask.number, "the engineer holds the gate task");

          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "submit_work_product",
              agentId: live.agentId,
              taskId: String(gateTask.number),
              noPrReason: "journey: config-only change",
              commitShas: [],
              filesChanged: [],
              summary: "journey: no PR",
            },
            "PR_REQUIRED"
          );
          await act(ctx, "system", {
            action: "update_policy",
            workLoop: { requireLinkedPr: false },
          });
          j.equal((await readPolicy()).requireLinkedPr, false, "the gate is off, read back");
          const accepted = outcome(
            await submitWorkProductRaw(ctx, live, gateTask.number, {
              noPrReason: "journey: config-only change",
              summary: "Config-only change, no PR",
            })
          );
          j.expect(
            accepted.ok,
            `with the gate off a stated reason is accepted: [${accepted.code}] ${accepted.message}`
          );
          const stored = await listAll(ctx, "agent_manage", {
            action: "list_work_products",
            taskId: String(gateTask.number),
          });
          j.equal(stored.items.length, 1, "the PR-less work product is recorded");

          await act(ctx, "system", {
            action: "update_policy",
            workLoop: { requireLinkedPr: true },
          });
          await expectRefusal(
            ctx,
            "agent_work",
            { action: "submit_for_review", agentId: live.agentId, taskId: String(gateTask.number) },
            "PR_REQUIRED"
          );
        }
      );

      await j.step(
        "requireReview off: complete_task closes the task directly; back on, it is refused again",
        async () => {
          await expectRefusal(
            ctx,
            "agent_work",
            {
              action: "complete_task",
              agentId: live.agentId,
              taskId: String(gateTask.number),
              summary: "journey: gate on",
              autoCheckoutNext: false,
            },
            "REVIEW_REQUIRED"
          );
          await act(ctx, "system", { action: "update_policy", workLoop: { requireReview: false } });
          j.equal((await readPolicy()).requireReview, false, "the review gate is off, read back");
          await act(ctx, "agent_work", {
            action: "complete_task",
            agentId: live.agentId,
            taskId: String(gateTask.number),
            summary: "Config-only change shipped",
            autoCheckoutNext: false,
          });
          held.splice(
            held.findIndex((h) => h.agentId === live.agentId),
            1
          );
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(gateTask.number),
          });
          j.equal(
            String(issue.status).toLowerCase(),
            "closed",
            "with the gate off complete_task closes the issue"
          );
          await act(ctx, "system", { action: "update_policy", workLoop: { requireReview: true } });
          j.equal((await readPolicy()).requireReview, true, "the review gate is back on");
        }
      );

      await j.step("the policy is back as the journey found it", async () => {
        await restorePolicy();
        j.equal(JSON.stringify(await readPolicy()), JSON.stringify(original), "policy restored");
      });
    } finally {
      await j.step(
        "teardown: restore the policy, release claims, deregister agents, close the fixtures",
        async () => {
          await restorePolicy(true);
          await teardown(ctx, held, agentIds, issueNumbers);
        }
      );
    }
  },
});
