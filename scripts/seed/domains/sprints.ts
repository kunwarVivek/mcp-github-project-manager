import { act, arr, dataOf, entity, listAll, str } from "../journeys/support";
import { isRecord, type Json } from "../runtime/client";
import { defineDomain } from "../runtime/dag";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need, put } from "../state";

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
  estimatePoints: { smoke: 45, full: 80 },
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
  },
});
