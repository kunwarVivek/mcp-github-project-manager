import { isRecord } from "../runtime/client";
import { defineDomain } from "../runtime/dag";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need, put } from "../state";

const DAY_MS = 86_400_000;
const SPRINT_DAYS = 14;

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function asList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of ["sprints", "items", "issues", "data", "result"]) {
      const value = data[key];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

function numberField(data: unknown, key: string): number | undefined {
  return isRecord(data) && typeof data[key] === "number" ? data[key] : undefined;
}

function idOf(data: unknown, what: string): string {
  if (isRecord(data) && typeof data.id === "string" && data.id) return data.id;
  throw new Error(`${what} returned no sprint id: ${JSON.stringify(data).slice(0, 300)}`);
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
    const nodeIds = chosen.map((task) => {
      if (!task.nodeId)
        throw new Error(`task #${task.number} has no nodeId; cannot add to a sprint`);
      return task.nodeId;
    });

    // Sprint 1 starts today so it is the current sprint; Sprint 2 follows it.
    // Sequential: GitHub keeps one iteration per start date and drops overlaps.
    const created = async (step: string, title: string, startOffset: number) => {
      const { data } = await ctx.client.call("manage_sprints", {
        action: "create",
        projectId,
        title: tagged(ctx, title),
        description: `Seed ${ctx.runId}: ${title}`,
        startDate: isoDay(startOffset),
        endDate: isoDay(startOffset + SPRINT_DAYS - 1),
        idempotencyKey: stepKey(ctx, step),
      });
      const id = idOf(data, `manage_sprints/create ${title}`);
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

    const listed = await ctx.client.call("manage_sprints", { action: "list", projectId });
    const ids = asList(listed.data).map((s) => (isRecord(s) ? s.id : undefined));
    for (const sprint of [current, next]) {
      if (!ids.includes(sprint.id)) {
        throw new Error(
          `manage_sprints/list on the seed project lacks ${sprint.title} (${sprint.id}); observed ids ${JSON.stringify(ids)}`
        );
      }
    }

    // add to the current sprint
    const added = await ctx.client.call("manage_sprints", {
      action: "add_issues",
      projectId,
      sprintId: current.id,
      issueIds: nodeIds,
    });
    const addedCount = numberField(added.data, "addedIssues");
    if (addedCount !== count) {
      throw new Error(
        `manage_sprints/add_issues expected addedIssues=${count}, observed ${JSON.stringify(added.data).slice(0, 400)}`
      );
    }

    const metricsOf = async (includeIssues: boolean) =>
      (
        await ctx.client.call("manage_sprints", {
          action: "get_metrics",
          projectId,
          sprintId: current.id,
          includeIssues,
        })
      ).data;

    const afterAdd = await pollUntil(
      "sprint metrics after add_issues",
      () => metricsOf(true),
      (m) => numberField(m, "totalIssues") === count
    );
    const members = asList(isRecord(afterAdd) ? afterAdd.issues : undefined).map((i) =>
      isRecord(i) ? i.number : undefined
    );
    for (const task of chosen) {
      if (members.length > 0 && !members.includes(task.number)) {
        throw new Error(
          `sprint metrics issues lack task #${task.number}; observed ${JSON.stringify(members)}`
        );
      }
    }

    const cur = await ctx.client.call("manage_sprints", {
      action: "get_current",
      projectId,
      includeIssues: false,
    });
    if (!isRecord(cur.data) || cur.data.id !== current.id) {
      throw new Error(
        `manage_sprints/get_current expected ${current.id}, observed ${JSON.stringify(cur.data).slice(0, 300)}`
      );
    }

    // remove the last task and verify totals drop
    const removed = chosen[chosen.length - 1];
    const removeNode = nodeIds[nodeIds.length - 1];
    await ctx.client.call("manage_sprints", {
      action: "remove_issues",
      projectId,
      sprintId: current.id,
      issueIds: [removeNode],
    });
    const afterRemove = await pollUntil(
      "sprint metrics after remove_issues",
      () => metricsOf(true),
      (m) => numberField(m, "totalIssues") === count - 1
    );
    const left = asList(isRecord(afterRemove) ? afterRemove.issues : undefined).map((i) =>
      isRecord(i) ? i.number : undefined
    );
    if (left.includes(removed.number)) {
      throw new Error(`task #${removed.number} still in sprint after remove_issues`);
    }
    ctx.log(
      `sprints: ${current.id} holds ${count - 1} of ${count} after removing #${removed.number}`
    );
  },
});
