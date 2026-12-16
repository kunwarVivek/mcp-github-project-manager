import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defaultBranchName } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import {
  act,
  dataOf,
  entity,
  expectCode,
  listAll,
  listPage,
  outcome,
  rec,
  send,
  str,
} from "./support";

const JOURNEY = "ops-surround";
const DAY_MS = 86_400_000;

const isoDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);

/** `goal` of a sprint_health answer, whichever level the executor nests it at. */
function goalOf(body: Json): unknown {
  if (body.goal !== undefined) return body.goal;
  // sprint_health carries the goal on its health body
  if (isRecord(body.health) && body.health.goal !== undefined) return body.health.goal;
  return isRecord(body.data) ? body.data.goal : undefined;
}

/**
 * Role: project admin / PM, on the edges of the product: the sprint goal that must survive a
 * round trip through GitHub, the previews that must not write, the repository allow-list that
 * must refuse, and the read-only surfaces that must answer on a repository without Actions or
 * branch protection.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["labels-milestones", "project", "sprints"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const sprint = need(ctx.shared, "sprints.current");
    let originalGoal = "";

    await j.step("the sprint goal is stored on GitHub and read back by get_current", async () => {
      const current = dataOf(
        await act(ctx, "manage_sprints", { action: "get_current", projectId }),
        "get_current"
      );
      j.equal(current.id, sprint.id, "get_current is the seed's running sprint");
      originalGoal = typeof current.description === "string" ? current.description : "";
      const goal = `Ship instant refunds to 5% of customers (seed ${ctx.runId})`;
      await act(ctx, "manage_sprints", {
        action: "update",
        projectId,
        sprintId: sprint.id,
        description: goal,
      });
      const read = await pollUntil(
        "get_current shows the new goal",
        async () =>
          dataOf(
            await act(ctx, "manage_sprints", { action: "get_current", projectId }),
            "get_current"
          ),
        (data) => data.description === goal,
        { timeoutMs: 30_000, everyMs: 3_000 }
      );
      j.equal(read.description, goal, "the goal reads back as description");
      j.expect(
        read.goalFailure === undefined,
        `the goal could be read: ${String(read.goalFailure)}`
      );

      const health = await entity(ctx, "analytics", { action: "sprint_health", projectId });
      j.equal(goalOf(health), goal, "the PM's sprint brief carries the same goal");

      const updates = await listAll(ctx, "manage_status_updates", {
        action: "list",
        projectId,
        view: "detail",
        limit: 20,
      });
      j.expect(
        updates.items.some((u) => JSON.stringify(u).includes(goal)),
        "the goal is stored as a project status update on GitHub"
      );

      await act(ctx, "manage_sprints", {
        action: "update",
        projectId,
        sprintId: sprint.id,
        description: "",
      });
      const cleared = dataOf(
        await act(ctx, "manage_sprints", { action: "get_current", projectId }),
        "get_current"
      );
      j.expect(
        cleared.description === "" || cleared.description === undefined,
        `an empty description clears the goal, got ${JSON.stringify(cleared.description)}`
      );
      if (originalGoal !== "") {
        await act(ctx, "manage_sprints", {
          action: "update",
          projectId,
          sprintId: sprint.id,
          description: originalGoal,
        });
      }
    });

    await j.step(
      "sprint delete: the preview deletes nothing, a delete without confirm is refused, a confirmed one removes the sprint",
      async () => {
        const created = dataOf(
          await act(ctx, "manage_sprints", {
            action: "create",
            projectId,
            title: `Scratch sprint [${ctx.runId}]`,
            description: "Throwaway sprint for the delete preview",
            startDate: isoDay(90),
            endDate: isoDay(96),
          }),
          "create scratch sprint"
        );
        const id = str(created.id, "scratch sprint id");
        ctx.manifest.record({
          domain: `journey:${JOURNEY}`,
          kind: "sprint",
          id,
          cleanup: {
            tool: "manage_sprints",
            args: { action: "delete", projectId, sprintId: id, confirm: true },
          },
        });
        const ids = async () =>
          (await listAll(ctx, "manage_sprints", { action: "list", projectId })).items.map(
            (s) => s.id
          );

        const preview = dataOf(
          await act(ctx, "manage_sprints", {
            action: "delete",
            projectId,
            sprintId: id,
            dryRun: true,
          }),
          "delete preview"
        );
        j.equal(preview.dryRun, true, "the answer says it was a preview");
        j.equal(preview.deleted, false, "a preview deletes nothing");
        j.expect((await ids()).includes(id), "the sprint is still listed after the preview");

        const unconfirmed = outcome(
          await send(ctx, "manage_sprints", { action: "delete", projectId, sprintId: id })
        );
        j.expect(!unconfirmed.ok, "a delete without confirm must be refused");
        j.expect((await ids()).includes(id), "the sprint is still listed after the refusal");

        await act(ctx, "manage_sprints", {
          action: "delete",
          projectId,
          sprintId: id,
          confirm: true,
        });
        const left = await pollUntil(
          "the deleted sprint disappears",
          ids,
          (all) => !all.includes(id),
          {
            timeoutMs: 30_000,
            everyMs: 3_000,
          }
        );
        j.expect(!left.includes(id), "the confirmed delete removed the sprint");
      }
    );

    await j.step("a repository outside the allow-list is refused REPO_NOT_ALLOWED", async () => {
      const refused = expectCode(
        await send(ctx, "manage_issues", {
          action: "list",
          owner: "torvalds",
          repo: "linux",
          limit: 1,
        }),
        "REPO_NOT_ALLOWED"
      );
      j.expect(
        /allow/i.test(refused.message),
        `the refusal must say the repository is not allowed: "${refused.message}"`
      );
      // The configured repository is always allowed.
      listPage(
        (
          await ctx.client.call("manage_issues", {
            action: "list",
            owner: ctx.owner,
            repo: ctx.repo,
            limit: 1,
          })
        ).data,
        "list on the configured repository"
      );
    });

    await j.step(
      "manage_workflows lists the repository's workflows (none is a valid answer)",
      async () => {
        const page = listPage(
          (await ctx.client.call("manage_workflows", { action: "list_workflows" })).data,
          "list_workflows"
        );
        for (const w of page.items) {
          j.expect(
            typeof w.name === "string",
            `a workflow has a name: ${JSON.stringify(w).slice(0, 200)}`
          );
        }
      }
    );

    await j.step(
      "branch protection update_protection dryRun changes nothing (or the plan refuses it with a typed code)",
      async () => {
        const branch = await defaultBranchName(ctx);
        const reply = await send(ctx, "manage_branches", {
          action: "update_protection",
          branch,
          dryRun: true,
          required_linear_history: true,
          required_pull_request_reviews: { required_approving_review_count: 1 },
        });
        if (reply.isError) {
          const refusal = outcome(reply);
          j.expect(
            ["PLAN_REQUIRED", "NOT_FOUND"].includes(refusal.code ?? ""),
            `update_protection dryRun must succeed or be refused PLAN_REQUIRED|NOT_FOUND, got [${refusal.code}] ${refusal.message.slice(0, 300)}`
          );
          ctx.log(
            `update_protection dryRun refused with ${refusal.code} (free private repository)`
          );
          return;
        }
        const preview = dataOf(outcome(reply), "update_protection dryRun");
        j.equal(preview.dryRun, true, "the answer says it was a preview");
        j.equal(preview.applied, false, "a preview applies nothing");
        j.expect(isRecord(preview.changes), "a preview reports the changes it would make");
        const after = await send(ctx, "manage_branches", { action: "get_protection", branch });
        if (!after.isError) {
          const rules = rec(rec(after.body, "outcome").data, "protection");
          j.equal(rules.protected, false, "the previewed rules were not applied");
        }
      }
    );
  },
});
