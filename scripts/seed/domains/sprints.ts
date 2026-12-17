import { act, arr, dataOf, entity, expectCode, int, listAll, send, str } from "../journeys/support";
import { isRecord, type Json } from "../runtime/client";
import { defineDomain } from "../runtime/dag";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need, put } from "../state";
import { Checks, expectNotFound } from "./project";

const DAY_MS = 86_400_000;
const SPRINT_DAYS = 14;

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** Issue numbers of the issues a metrics answer lists (empty when the issues were not requested). */
function issueNumbers(metrics: Json): unknown[] {
  return (Array.isArray(metrics.issues) ? metrics.issues : []).map((i) =>
    isRecord(i) ? i.number : undefined
  );
}

export const domain = defineDomain({
  name: "sprints",
  dependsOn: ["work-breakdown"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 25, full: 25 },
  async run(ctx) {
    const projectId = need(ctx.shared, "project.id");
    const tasks = need(ctx.shared, "work.tasks");
    const count = ctx.tier === "smoke" ? 2 : 3;
    const chosen = tasks.slice(0, count);
    if (chosen.length < count) {
      throw new Error(`sprints needs ${count} tasks from work-breakdown, found ${chosen.length}`);
    }
    // A sprint names its issues by number, as digit strings.
    const issueIds = chosen.map((task) => String(task.number));

    // Sprint 1 starts today so it is the current sprint; Sprint 2 follows it.
    // Sequential: GitHub keeps one iteration per start date and drops overlaps.
    const created = async (step: string, title: string, startOffset: number) => {
      const sprint = dataOf(
        await act(ctx, "manage_sprints", {
          action: "create",
          projectId,
          title: tagged(ctx, title),
          description: `Seed ${ctx.runId}: ${title}`,
          startDate: isoDay(startOffset),
          endDate: isoDay(startOffset + SPRINT_DAYS - 1),
          idempotencyKey: stepKey(ctx, step),
        }),
        `manage_sprints/create ${title}`
      );
      const id = str(sprint.id, `manage_sprints/create ${title} id`);
      ctx.manifest.record({
        domain: "sprints",
        kind: "sprint",
        id,
        cleanup: {
          tool: "manage_sprints",
          args: { action: "delete", projectId, sprintId: id, confirm: true },
        },
      });
      // endDate is the last day, inclusive: the sprint reads back with the day it was created with.
      const lastDay = str(sprint.endDate, `manage_sprints/create ${title} endDate`).slice(0, 10);
      if (lastDay !== isoDay(startOffset + SPRINT_DAYS - 1)) {
        throw new Error(
          `manage_sprints/create ${title}: endDate should read back as its last day ${isoDay(startOffset + SPRINT_DAYS - 1)}, observed ${lastDay}`
        );
      }
      return { id, title: tagged(ctx, title) };
    };

    const current = await created("sprint-1", "Sprint 1", 0);
    put(ctx.shared, "sprints.current", current);
    const next = await created("sprint-2", "Sprint 2", SPRINT_DAYS);
    put(ctx.shared, "sprints.next", next);

    const { items: listed } = await listAll(ctx, "manage_sprints", { action: "list", projectId });
    const ids = listed.map((s) => s.id);
    for (const sprint of [current, next]) {
      if (!ids.includes(sprint.id)) {
        throw new Error(
          `manage_sprints/list on the seed project lacks ${sprint.title} (${sprint.id}); observed ids ${JSON.stringify(ids)}`
        );
      }
    }

    // add to the current sprint: the outcome names every issue it assigned
    const added = dataOf(
      await act(ctx, "manage_sprints", {
        action: "add_issues",
        projectId,
        sprintId: current.id,
        issueIds,
      }),
      "manage_sprints/add_issues"
    );
    const succeeded = arr(added.succeeded, "add_issues.succeeded");
    if (succeeded.length !== count) {
      throw new Error(
        `manage_sprints/add_issues expected ${count} succeeded issues, observed ${JSON.stringify(added).slice(0, 400)}`
      );
    }

    const metricsOf = (includeIssues: boolean) =>
      entity(ctx, "manage_sprints", {
        action: "get_metrics",
        projectId,
        sprintId: current.id,
        includeIssues,
      });

    const afterAdd = await pollUntil(
      "sprint metrics after add_issues",
      () => metricsOf(true),
      (m) => m.totalIssues === count
    );
    const members = issueNumbers(afterAdd);
    for (const task of chosen) {
      if (members.length > 0 && !members.includes(task.number)) {
        throw new Error(
          `sprint metrics issues lack task #${task.number}; observed ${JSON.stringify(members)}`
        );
      }
    }

    const cur = dataOf(
      await act(ctx, "manage_sprints", { action: "get_current", projectId, includeIssues: false }),
      "manage_sprints/get_current"
    );
    if (cur.id !== current.id) {
      throw new Error(
        `manage_sprints/get_current expected ${current.id}, observed ${JSON.stringify(cur).slice(0, 300)}`
      );
    }

    // remove the last task and verify totals drop
    const removed = chosen[chosen.length - 1];
    await act(ctx, "manage_sprints", {
      action: "remove_issues",
      projectId,
      sprintId: current.id,
      issueIds: [String(removed.number)],
    });
    const afterRemove = await pollUntil(
      "sprint metrics after remove_issues",
      () => metricsOf(true),
      (m) => m.totalIssues === count - 1
    );
    const left = issueNumbers(afterRemove);
    if (left.includes(removed.number)) {
      throw new Error(`task #${removed.number} still in sprint after remove_issues`);
    }
    ctx.log(
      `sprints: ${current.id} holds ${count - 1} of ${count} after removing #${removed.number}`
    );

    // ── plan: a goal-bearing planned sprint with its issue, in one step ─────
    // The task just removed from Sprint 1 is free (an issue sits in one iteration).
    const goals = ["Ship refund initiation", "Keep ledger reversals idempotent"];
    const planTitle = tagged(ctx, "Sprint 3");
    const planned = dataOf(
      await act(ctx, "manage_sprints", {
        action: "plan",
        projectId,
        sprint: {
          title: planTitle,
          startDate: isoDay(2 * SPRINT_DAYS),
          endDate: isoDay(3 * SPRINT_DAYS - 1),
          goals,
        },
        issueIds: [String(removed.number)],
      }),
      "manage_sprints/plan"
    );
    const plannedId = str(planned.id, "manage_sprints/plan id");
    ctx.manifest.record({
      domain: "sprints",
      kind: "sprint",
      id: plannedId,
      cleanup: {
        tool: "manage_sprints",
        args: { action: "delete", projectId, sprintId: plannedId, confirm: true },
      },
    });
    const plannedList = await pollUntil(
      "planned sprint listed by status planned",
      async () =>
        (
          await listAll(ctx, "manage_sprints", {
            action: "list",
            projectId,
            status: "planned",
            view: "detail",
          })
        ).items,
      (items) => items.some((s) => s.id === plannedId)
    );
    const plannedSprint = plannedList.find((s) => s.id === plannedId);
    const goalText = String(plannedSprint?.description ?? "");
    for (const goal of goals) {
      if (!goalText.includes(goal)) {
        throw new Error(
          `manage_sprints/plan lost the goal "${goal}": description is ${JSON.stringify(goalText)}`
        );
      }
    }
    const itemsOf = async (sprintId: string): Promise<number[]> =>
      (
        await listAll(ctx, "manage_sprints", { action: "list_items", projectId, sprintId })
      ).items.map((i) => int(i.issueNumber, "sprint item issueNumber"));
    const inPlanned = await pollUntil(
      "planned sprint lists its issue",
      () => itemsOf(plannedId),
      (nums) => nums.includes(removed.number)
    );
    if (inPlanned.length !== 1) {
      throw new Error(
        `manage_sprints/plan assigned 1 issue, list_items shows ${JSON.stringify(inPlanned)}`
      );
    }

    // ── find_by_date: the iteration that contains a date ───────────────────
    const byDate = async (offsetDays: number) =>
      dataOf(
        await act(ctx, "manage_sprints", {
          action: "find_by_date",
          projectId,
          date: isoDay(offsetDays),
        }),
        "manage_sprints/find_by_date"
      );
    for (const [label, offset, expected] of [
      ["today", 0, current.id],
      ["the last day of Sprint 1", SPRINT_DAYS - 1, current.id],
      ["the first day of Sprint 2 (no gap after Sprint 1)", SPRINT_DAYS, next.id],
      ["inside Sprint 2", SPRINT_DAYS + 3, next.id],
      ["inside Sprint 3", 2 * SPRINT_DAYS + 3, plannedId],
    ] as const) {
      const found = await byDate(offset);
      if (found.id !== expected) {
        throw new Error(
          `find_by_date ${label} expected iteration ${expected}, observed ${JSON.stringify(found).slice(0, 300)}`
        );
      }
    }

    // ── get_config: the iteration field lists every sprint the seed made ────
    const config = await entity(ctx, "manage_sprints", { action: "get_config", projectId });
    const configured = arr(config.iterations, "get_config.iterations").map((i) =>
      isRecord(i) ? i.id : undefined
    );
    for (const sprint of [current, next, { id: plannedId }]) {
      if (!configured.includes(sprint.id)) {
        throw new Error(
          `get_config iterations lack ${sprint.id}; observed ${JSON.stringify(configured)}`
        );
      }
    }
    if (typeof config.fieldId !== "string" || typeof config.duration !== "number") {
      throw new Error(
        `get_config should name the field and default duration: ${JSON.stringify(config).slice(0, 300)}`
      );
    }

    // ── assign_items: move the issue by project item id, Sprint 3 -> Sprint 2 ─
    if (!removed.itemId) throw new Error(`task #${removed.number} has no project item id`);
    const assigned = dataOf(
      await act(ctx, "manage_sprints", {
        action: "assign_items",
        projectId,
        sprintId: next.id,
        itemIds: [removed.itemId],
      }),
      "manage_sprints/assign_items"
    );
    if (arr(assigned.succeeded, "assign_items.succeeded").length !== 1) {
      throw new Error(
        `assign_items expected 1 succeeded item, observed ${JSON.stringify(assigned)}`
      );
    }
    await pollUntil(
      "assign_items puts the issue in Sprint 2",
      () => itemsOf(next.id),
      (nums) => nums.includes(removed.number)
    );
    const leftPlanned = await itemsOf(plannedId);
    if (leftPlanned.includes(removed.number)) {
      throw new Error(
        `an issue sits in one iteration: #${removed.number} is still in the planned sprint ${JSON.stringify(leftPlanned)}`
      );
    }
    // Sprint 1 is untouched by all of the above.
    const stillOne = await metricsOf(false);
    if (stillOne.totalIssues !== count - 1) {
      throw new Error(
        `Sprint 1 changed: totalIssues ${String(stillOne.totalIssues)}, expected ${count - 1}`
      );
    }
  },
});

/**
 * Typed refusals of manage_sprints. Leaf domain: bug 2pt.7 (untyped errors) turns it
 * red without blocking the insight domain that builds on the sprints.
 */
export const coverage = defineDomain({
  name: "sprints-coverage",
  dependsOn: ["sprints"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 10, full: 10 },
  async run(ctx) {
    const projectId = need(ctx.shared, "project.id");
    const current = need(ctx.shared, "sprints.current");
    const checks = new Checks(ctx);

    await checks.run("find_by_date outside every sprint is NO_ITERATION_FOR_DATE", async () => {
      expectCode(
        await send(ctx, "manage_sprints", {
          action: "find_by_date",
          projectId,
          date: "2001-01-01",
        }),
        "NO_ITERATION_FOR_DATE"
      );
    });
    await checks.run(
      "delete without dryRun or confirm is CONFIRMATION_REQUIRED and deletes nothing",
      async () => {
        expectCode(
          await send(ctx, "manage_sprints", { action: "delete", projectId, sprintId: current.id }),
          "CONFIRMATION_REQUIRED"
        );
        const { items } = await listAll(ctx, "manage_sprints", { action: "list", projectId });
        if (!items.some((s) => s.id === current.id)) {
          throw new Error("a refused delete removed the sprint anyway");
        }
      }
    );
    const unknownSprint = "0a1b2c3d";
    for (const [name, args] of [
      ["get_metrics", { action: "get_metrics", projectId, sprintId: unknownSprint }],
      ["list_items", { action: "list_items", projectId, sprintId: unknownSprint }],
      ["update", { action: "update", projectId, sprintId: unknownSprint, title: "x" }],
      ["delete (dryRun)", { action: "delete", projectId, sprintId: unknownSprint, dryRun: true }],
      [
        "assign_items",
        {
          action: "assign_items",
          projectId,
          sprintId: unknownSprint,
          itemIds: ["PVTI_lADOAAAAAAAAAAAAzgAAAAA"],
        },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      await checks.run(
        `[bug 2pt.7] manage_sprints/${name} on an unknown sprint is NOT_FOUND`,
        async () => {
          expectNotFound(await send(ctx, "manage_sprints", args));
        }
      );
    }
    checks.finish();
  },
});
