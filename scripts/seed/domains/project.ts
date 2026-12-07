import { isRecord } from "../runtime/client";
import { defineDomain } from "../runtime/dag";
import { stepKey, tagged } from "../runtime/util";
import { put } from "../state";

const AGENT_FIELD_NAMES = [
  "agent_claimed_by",
  "agent_claimed_at",
  "agent_status",
  "agent_work_branch",
  "agent_pr_number",
  "agent_heartbeat_at",
  "agent_progress",
];

const README = `# Acme Payments - Instant Refunds

## Goal
Customers see approved refunds in their account within seconds, not days.

## Team charter
- PM owns the PRD and priorities (Priority field: P0/P1/P2).
- Engineers claim tasks through the agent workflow; one claim per task.
- Reviewers approve work products before an issue closes.

## Conventions
- Area field: API, Ledger or Notify. Estimate: story points.
- Every issue carries the run tag label; blocked work is linked, not hidden.
`;

function asArray(data: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(data)) {
    throw new Error(`${what} returned a non-array: ${JSON.stringify(data)?.slice(0, 300)}`);
  }
  return data.filter(isRecord);
}

export const domain = defineDomain({
  name: "project",
  dependsOn: ["preflight"],
  tiers: ["smoke", "full"],
  // create 4 + readme 3 + fields 3x2 (+2 Points in full) + setup 9 + reads ~8
  estimatePoints: { smoke: 35, full: 40 },
  async run(ctx) {
    const title = tagged(ctx, "Acme Payments - Instant Refunds");

    // Project: create always links GITHUB_REPO and is not idempotent; the run id
    // in the title keeps reruns from colliding.
    const { data: created } = await ctx.client.call("manage_project", {
      action: "create",
      title,
      shortDescription: "Instant Refunds delivery: PRD, epics, stories and agent-claimed tasks",
    });
    if (!isRecord(created) || typeof created.id !== "string") {
      throw new Error(
        `manage_project/create returned no project id: ${JSON.stringify(created)?.slice(0, 300)}`
      );
    }
    const projectId = created.id;
    const number = typeof created.number === "number" ? created.number : 0;
    ctx.manifest.record({
      domain: "project",
      kind: "project",
      id: projectId,
      number: number || undefined,
      url: typeof created.url === "string" ? created.url : undefined,
      cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
    });
    put(ctx.shared, "project.id", projectId);
    put(ctx.shared, "project.number", number);
    put(ctx.shared, "project.title", title);

    // Readme, then read it back.
    await ctx.client.call("manage_project", { action: "update_readme", projectId, readme: README });
    const { data: readme } = await ctx.client.call("manage_project", {
      action: "get_readme",
      projectId,
    });
    const readmeText = typeof readme === "string" ? readme : JSON.stringify(readme);
    if (!readmeText.includes("Instant Refunds")) {
      throw new Error(`readme not persisted: get_readme returned ${readmeText?.slice(0, 200)}`);
    }

    // Link verification: the project must list the scratch repo.
    const { data: linked } = await ctx.client.call("manage_project", {
      action: "list_linked_repos",
      projectId,
    });
    if (!JSON.stringify(linked).toLowerCase().includes(ctx.repo.toLowerCase())) {
      throw new Error(
        `project is not linked to ${ctx.owner}/${ctx.repo}: ${JSON.stringify(linked)?.slice(0, 300)}`
      );
    }

    // Custom fields (serial: GitHub answers 'temporary conflict' under concurrency).
    const fieldSpecs: Array<{
      name: string;
      type: "single_select" | "number";
      options?: string[];
    }> = [
      { name: "Priority", type: "single_select", options: ["P0", "P1", "P2"] },
      { name: "Estimate", type: "number" },
      { name: "Area", type: "single_select", options: ["API", "Ledger", "Notify"] },
      // Story points: work-breakdown sets them on every task and analytics velocity reads them.
      { name: "Points", type: "number" },
    ];

    for (const spec of fieldSpecs) {
      await ctx.client.call("manage_project", {
        action: "create_field",
        projectId,
        name: spec.name,
        type: spec.type,
        options: spec.options?.map((name) => ({ name })),
        idempotencyKey: stepKey(ctx, `field-${spec.name.toLowerCase()}`),
      });
    }

    // Agent orchestration fields (idempotent).
    const { data: setup } = await ctx.client.call("manage_project", {
      action: "setup_agent_fields",
      projectId,
    });
    const createdAgent = isRecord(setup) && Array.isArray(setup.created) ? setup.created : [];
    const existingAgent = isRecord(setup) && Array.isArray(setup.existing) ? setup.existing : [];
    if (createdAgent.length + existingAgent.length < AGENT_FIELD_NAMES.length) {
      throw new Error(
        `setup_agent_fields reported ${createdAgent.length} created + ${existingAgent.length} existing, expected ${AGENT_FIELD_NAMES.length}`
      );
    }

    // Read every field back and capture ids.
    const { data: fieldsData } = await ctx.client.call("manage_project", {
      action: "list_fields",
      projectId,
    });
    const fields = asArray(fieldsData, "manage_project/list_fields");
    const fieldIds: Record<string, string> = {};
    for (const field of fields) {
      if (typeof field.name === "string" && typeof field.id === "string") {
        fieldIds[field.name] = field.id;
      }
    }
    const expectedNames = [...fieldSpecs.map((s) => s.name), ...AGENT_FIELD_NAMES];
    const missing = expectedNames.filter((n) => fieldIds[n] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `fields missing after create: ${missing.join(", ")}; observed: ${Object.keys(fieldIds).join(", ")}`
      );
    }
    for (const spec of fieldSpecs) {
      if (!spec.options) continue;
      const field = fields.find((f) => f.name === spec.name);
      const options = Array.isArray(field?.options)
        ? field.options.filter(isRecord).map((o) => o.name)
        : [];
      const absent = spec.options.filter((o) => !options.includes(o));
      if (absent.length > 0) {
        throw new Error(
          `field ${spec.name} lacks options ${absent.join(", ")}; observed: ${options.join(", ")}`
        );
      }
    }
    put(ctx.shared, "project.fieldIds", fieldIds);

    // Views: a board for status flow and a table for triage.
    const viewSpecs = [
      { name: "Board", layout: "board" },
      { name: "Table", layout: "table" },
    ] as const;
    for (const view of viewSpecs) {
      await ctx.client.call("manage_project", {
        action: "create_view",
        projectId,
        name: view.name,
        layout: view.layout,
      });
    }
    const { data: viewsData } = await ctx.client.call("manage_project", {
      action: "list_views",
      projectId,
    });
    const views = asArray(viewsData, "manage_project/list_views");
    for (const view of viewSpecs) {
      const found = views.find((v) => v.name === view.name);
      if (!found) {
        throw new Error(
          `view "${view.name}" missing; observed: ${views.map((v) => String(v.name)).join(", ")}`
        );
      }
      if (!String(found.layout).toLowerCase().includes(view.layout)) {
        throw new Error(
          `view "${view.name}" has layout ${String(found.layout)}, expected ${view.layout}`
        );
      }
    }

    ctx.log(
      `project ${projectId} "${title}" with ${Object.keys(fieldIds).length} fields, ${views.length} views`
    );
  },
});
