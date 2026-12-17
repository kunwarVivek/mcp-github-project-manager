import {
  act,
  dataOf,
  entity,
  expectCode,
  listAll,
  type Outcome,
  outcome,
  send,
  str,
} from "../journeys/support";
import { isRecord, type Json, type RawReply } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { gh, githubToken } from "../runtime/github";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need, put } from "../state";

// ---------------------------------------------------------------------------
// Coverage kit, shared by the four coverage domains (project, sprints, delivery,
// work-breakdown). Kept here because support.ts is owned by another lane.
// ---------------------------------------------------------------------------

/**
 * Runs independent coverage checks so one red check does not hide the others:
 * every check runs, `finish` throws once with every failure.
 */
export class Checks {
  private readonly ctx: SeedContext;
  private readonly failures: string[] = [];
  private passed = 0;

  constructor(ctx: SeedContext) {
    this.ctx = ctx;
  }

  async run(name: string, check: () => Promise<void>): Promise<void> {
    try {
      await check();
      this.passed += 1;
      this.ctx.log(`ok: ${name}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.failures.push(`${name}: ${reason}`);
      this.ctx.log(`RED: ${name}: ${reason}`);
    }
  }

  finish(): void {
    if (this.failures.length === 0) {
      this.ctx.log(`${this.passed} coverage checks passed`);
      return;
    }
    throw new Error(
      `${this.failures.length} of ${this.passed + this.failures.length} coverage checks failed:\n- ${this.failures.join("\n- ")}`
    );
  }
}

const SYMBOLIC_CODE = /^[A-Z][A-Z0-9_]+$/;

/**
 * A refusal the product must TYPE (bug 2pt.7): an `ok:false` outcome whose code is a
 * stable symbol such as NOT_FOUND, never a numeric JSON-RPC code or "unknown". With
 * `exact` the symbol must also be that one.
 */
export function expectTyped(res: RawReply, exact?: string): Outcome {
  const result = outcome(res);
  const what = `${res.tool}/${res.action}`;
  if (result.ok) throw new Error(`${what} should have been refused but succeeded`);
  const code = result.code ?? "unknown";
  if (!SYMBOLIC_CODE.test(code)) {
    throw new Error(
      `${what} answered an untyped error [${code}] (expected a stable code${exact ? ` such as ${exact}` : ""}): ${result.message.slice(0, 200)}`
    );
  }
  if (exact !== undefined && code !== exact) {
    throw new Error(
      `${what} should be refused with ${exact}, got ${code}: ${result.message.slice(0, 200)}`
    );
  }
  return result;
}

/**
 * An unknown id must be refused with a stable code ending in NOT_FOUND (NOT_FOUND,
 * RESOURCE_NOT_FOUND, SPRINT_NOT_FOUND, DRAFT_NOT_FOUND, ...), never -32000 or a number,
 * and must explain itself in `state.hint` (bug 2pt.7).
 */
export function expectNotFound(res: RawReply): Outcome {
  const result = expectTyped(res);
  const what = `${res.tool}/${res.action}`;
  if (!/(^|_)NOT_FOUND$/.test(result.code ?? "")) {
    throw new Error(`${what} on an unknown id should be a *NOT_FOUND code, got ${result.code}`);
  }
  const hint = result.state?.hint;
  if (typeof hint !== "string" || hint.trim() === "") {
    throw new Error(
      `${what} [${result.code}] carries no state.hint: ${JSON.stringify(result.state)}`
    );
  }
  return result;
}

/** Whether the scratch owner is a user or an organization (org-only actions refuse for a user). */
export async function ownerKind(ctx: SeedContext): Promise<"User" | "Organization"> {
  const data = await gh(await githubToken(), "GET", `/users/${ctx.owner}`);
  const type = isRecord(data) ? data.type : undefined;
  if (type !== "User" && type !== "Organization") {
    throw new Error(`GitHub reports owner ${ctx.owner} as ${JSON.stringify(type)}`);
  }
  return type;
}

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

export const domain = defineDomain({
  name: "project",
  dependsOn: ["preflight"],
  tiers: ["smoke", "full"],
  // create 4 + readme 3 + fields 3x2 (+2 Points in full) + setup 9 + reads ~8
  estimatePoints: { smoke: 35, full: 35 },
  async run(ctx) {
    const title = tagged(ctx, "Acme Payments - Instant Refunds");

    // Project: create always links GITHUB_REPO and is not idempotent; the run id
    // in the title keeps reruns from colliding.
    const created = dataOf(
      await act(ctx, "manage_project", {
        action: "create",
        title,
        description: "Instant Refunds delivery: PRD, epics, stories and agent-claimed tasks",
      }),
      "manage_project/create"
    );
    const projectId = str(created.id, "project id");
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
    await act(ctx, "manage_project", { action: "update_readme", projectId, readme: README });
    const readme = await entity(ctx, "manage_project", { action: "get_readme", projectId });
    if (typeof readme.readme !== "string" || !readme.readme.includes("Instant Refunds")) {
      throw new Error(
        `readme not persisted: get_readme returned ${JSON.stringify(readme).slice(0, 200)}`
      );
    }

    // Link verification: the project must list the scratch repo.
    const linked = await listAll(ctx, "manage_project", { action: "list_linked_repos", projectId });
    if (!JSON.stringify(linked.items).toLowerCase().includes(ctx.repo.toLowerCase())) {
      throw new Error(
        `project is not linked to ${ctx.owner}/${ctx.repo}: ${JSON.stringify(linked.items).slice(0, 300)}`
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
      await act(ctx, "manage_project", {
        action: "create_field",
        projectId,
        name: spec.name,
        type: spec.type,
        ...(spec.options ? { options: spec.options.map((name) => ({ name })) } : {}),
        idempotencyKey: stepKey(ctx, `field-${spec.name.toLowerCase()}`),
      });
    }

    // Agent orchestration fields (idempotent).
    const setup = dataOf(
      await act(ctx, "agent_manage", { action: "setup_fields", projectId }),
      "agent_manage/setup_fields"
    );
    const createdAgent = Array.isArray(setup.created) ? setup.created : [];
    const existingAgent = Array.isArray(setup.existing) ? setup.existing : [];
    if (createdAgent.length + existingAgent.length < AGENT_FIELD_NAMES.length) {
      throw new Error(
        `setup_fields reported ${createdAgent.length} created + ${existingAgent.length} existing, expected ${AGENT_FIELD_NAMES.length}`
      );
    }

    // Read every field back and capture ids (detail view carries the select options).
    const { items: fields } = await listAll(ctx, "manage_project", {
      action: "list_fields",
      projectId,
      view: "detail",
    });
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
        ? field.options.map((o) => (isRecord(o) ? o.name : o))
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
      await act(ctx, "manage_project", {
        action: "create_view",
        projectId,
        name: view.name,
        layout: view.layout,
      });
    }
    const { items: views } = await listAll(ctx, "manage_project", {
      action: "list_views",
      projectId,
    });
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

    await projectLifecycle(ctx, projectId, title);
  },
});

function names(items: readonly Json[]): string[] {
  return items.map((i) => String(i.name));
}

/**
 * The project-level actions that change shared state: each runs to its read-back and
 * restores the state the other domains rely on (open, linked, titled as created).
 * They run here, before any domain uses the project, because a project that is
 * closed or unlinked while another domain works on it would fail that domain.
 */
async function projectLifecycle(ctx: SeedContext, projectId: string, title: string): Promise<void> {
  const checks = new Checks(ctx);
  const fullRepo = `${ctx.owner}/${ctx.repo}`.toLowerCase();

  await checks.run("manage_project get/update: description and title read back", async () => {
    const got = await entity(ctx, "manage_project", { action: "get", projectId });
    if (got.id !== projectId || got.title !== title || got.closed !== false) {
      throw new Error(`get expected the open project "${title}", got ${JSON.stringify(got)}`);
    }
    const description = `Seed ${ctx.runId}: description changed by update`;
    const renamed = `${title} (renamed)`;
    let titleChanged = false;
    try {
      titleChanged = true;
      const updated = dataOf(
        await act(ctx, "manage_project", {
          action: "update",
          projectId,
          description,
          title: renamed,
        }),
        "manage_project/update"
      );
      if (updated.description !== description || updated.title !== renamed) {
        throw new Error(`update answered ${JSON.stringify(updated).slice(0, 300)}`);
      }
      const reread = await entity(ctx, "manage_project", { action: "get", projectId });
      if (reread.description !== description || reread.title !== renamed) {
        throw new Error(
          `update did not persist: get answered ${JSON.stringify(reread).slice(0, 300)}`
        );
      }
    } finally {
      if (titleChanged) await act(ctx, "manage_project", { action: "update", projectId, title });
    }
    const restored = await entity(ctx, "manage_project", { action: "get", projectId });
    if (restored.title !== title) throw new Error(`title not restored: ${String(restored.title)}`);
    // An update that names nothing to change is refused, not silently accepted.
    expectCode(
      await send(ctx, "manage_project", { action: "update", projectId }),
      "NOTHING_TO_UPDATE"
    );
  });

  await checks.run("manage_project close/reopen: the active list follows the state", async () => {
    const listed = async (status: "active" | "closed") =>
      (await listAll(ctx, "manage_project", { action: "list", status, limit: 100 })).items.map(
        (p) => p.id
      );
    let closed = false;
    let reopened: Outcome | undefined;
    try {
      const result = dataOf(
        await act(ctx, "manage_project", { action: "close", projectId }),
        "close"
      );
      closed = true;
      if (result.closed !== true)
        throw new Error(`close answered ${JSON.stringify(result).slice(0, 300)}`);
      const got = await entity(ctx, "manage_project", { action: "get", projectId });
      if (got.closed !== true) throw new Error("get after close still says closed:false");
      await pollUntil(
        "closed project leaves the active list",
        () => listed("active"),
        (ids) => !ids.includes(projectId)
      );
      await pollUntil(
        "closed project joins the closed list",
        () => listed("closed"),
        (ids) => ids.includes(projectId)
      );
    } finally {
      if (closed) reopened = await act(ctx, "manage_project", { action: "reopen", projectId });
    }
    if (closed && dataOf(reopened as Outcome, "reopen").closed !== false) {
      throw new Error(
        `reopen answered ${JSON.stringify((reopened as Outcome).data).slice(0, 300)}`
      );
    }
    await pollUntil(
      "reopened project is active again",
      () => listed("active"),
      (ids) => ids.includes(projectId)
    );
  });

  await checks.run(
    "manage_project update_field: rename and option replacement read back",
    async () => {
      const created = dataOf(
        await act(ctx, "manage_project", {
          action: "create_field",
          projectId,
          name: "Scratch",
          type: "single_select",
          options: [{ name: "Alpha" }, { name: "Beta" }],
          idempotencyKey: stepKey(ctx, "field-scratch"),
        }),
        "create_field Scratch"
      );
      const fieldId = str(created.id, "scratch field id");
      const updated = dataOf(
        await act(ctx, "manage_project", {
          action: "update_field",
          projectId,
          fieldId,
          name: "Scratch Renamed",
          options: [{ name: "Gamma" }, { name: "Delta" }, { name: "Epsilon" }],
        }),
        "update_field"
      );
      if (updated.name !== "Scratch Renamed")
        throw new Error(`update_field answered ${JSON.stringify(updated).slice(0, 300)}`);
      const { items } = await listAll(ctx, "manage_project", {
        action: "list_fields",
        projectId,
        view: "detail",
      });
      const field = items.find((f) => f.id === fieldId);
      if (!field) throw new Error(`field ${fieldId} vanished from list_fields`);
      const options = Array.isArray(field.options)
        ? field.options.map((o) => (isRecord(o) ? String(o.name) : String(o)))
        : [];
      if (
        field.name !== "Scratch Renamed" ||
        [...options].sort().join() !== "Delta,Epsilon,Gamma"
      ) {
        throw new Error(
          `update_field not persisted: name ${String(field.name)}, options ${JSON.stringify(options)} (the old Alpha/Beta must be replaced)`
        );
      }
      if (items.some((f) => f.name === "Scratch"))
        throw new Error("the old field name is still listed");
    }
  );

  await checks.run("manage_project update_view/delete_view: rename, relayout, delete", async () => {
    const view = dataOf(
      await act(ctx, "manage_project", {
        action: "create_view",
        projectId,
        name: "Scratch view",
        layout: "table",
      }),
      "create_view"
    );
    const viewId = str(view.id, "scratch view id");
    const updated = dataOf(
      await act(ctx, "manage_project", {
        action: "update_view",
        projectId,
        viewId,
        name: "Scratch view renamed",
        layout: "board",
      }),
      "update_view"
    );
    if (updated.name !== "Scratch view renamed")
      throw new Error(`update_view answered ${JSON.stringify(updated).slice(0, 300)}`);
    const read = async () =>
      (await listAll(ctx, "manage_project", { action: "list_views", projectId })).items;
    const after = await pollUntil("update_view visible", read, (v) =>
      v.some((x) => x.id === viewId && x.name === "Scratch view renamed")
    );
    const found = after.find((x) => x.id === viewId);
    if (!String(found?.layout).toLowerCase().includes("board")) {
      throw new Error(`update_view layout expected board, observed ${String(found?.layout)}`);
    }
    await act(ctx, "manage_project", { action: "delete_view", projectId, viewId });
    const gone = await pollUntil(
      "deleted view leaves list_views",
      read,
      (v) => !v.some((x) => x.id === viewId)
    );
    if (!names(gone).includes("Board") || !names(gone).includes("Table")) {
      throw new Error(`delete_view removed more than its view: ${names(gone).join(", ")}`);
    }
  });

  await checks.run("manage_project unlink_from_repo/link_to_repo: the link follows", async () => {
    const linkedNames = async () =>
      (await listAll(ctx, "manage_project", { action: "list_linked_repos", projectId })).items.map(
        (r) => String(r.nameWithOwner).toLowerCase()
      );
    if (!(await linkedNames()).includes(fullRepo))
      throw new Error(`${fullRepo} is not linked before the test`);
    let unlinked = false;
    let relinked: Outcome | undefined;
    try {
      await act(ctx, "manage_project", { action: "unlink_from_repo", projectId });
      unlinked = true;
      await pollUntil(
        "unlinked repo leaves list_linked_repos",
        linkedNames,
        (n) => !n.includes(fullRepo)
      );
    } finally {
      if (unlinked)
        relinked = await act(ctx, "manage_project", { action: "link_to_repo", projectId });
    }
    if (relinked) {
      const link = dataOf(relinked, "link_to_repo");
      if (String(link.nameWithOwner).toLowerCase() !== fullRepo) {
        throw new Error(`link_to_repo answered ${JSON.stringify(link).slice(0, 300)}`);
      }
    }
    await pollUntil("relinked repo is listed again", linkedNames, (n) => n.includes(fullRepo));
  });

  checks.finish();
}

/**
 * Typed contracts and the organization-only actions of manage_project. Leaf domain:
 * its failures (bug 2pt.7 untyped errors) never block the domains that build on the
 * project, and nothing here changes the shared project.
 */
export const coverage = defineDomain({
  name: "project-coverage",
  dependsOn: ["project"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 30, full: 30 },
  async run(ctx) {
    const projectId = need(ctx.shared, "project.id");
    const checks = new Checks(ctx);
    const kind = await ownerKind(ctx);
    ctx.log(`scratch owner ${ctx.owner} is a ${kind}`);

    // --- unknown ids: typed *NOT_FOUND with a hint (bug 2pt.7) ---
    const unknownProject = "PVT_kwHOAAAAAAAAAAAA";
    const unknownView = "PVTV_lADOAAAAAAAAAAAAzgAAAAA";
    const unknownField = "PVTF_lADOAAAAAAAAAAAAzgAAAAA";
    const unknown: Array<[string, Record<string, unknown>]> = [
      ["get", { action: "get", projectId: unknownProject }],
      ["close", { action: "close", projectId: unknownProject }],
      ["update_view", { action: "update_view", projectId, viewId: unknownView, name: "x" }],
      ["delete_view", { action: "delete_view", projectId, viewId: unknownView }],
      ["update_field", { action: "update_field", projectId, fieldId: unknownField, name: "x" }],
    ];
    for (const [name, args] of unknown) {
      await checks.run(
        `[bug 2pt.7] manage_project/${name} on an unknown id is NOT_FOUND`,
        async () => {
          expectNotFound(await send(ctx, "manage_project", args));
        }
      );
    }

    if (kind === "User") {
      // User-owned projects: templates, teams and team roles do not exist; the product says so with a typed code.
      const refusals: Array<[string, string, Record<string, unknown>]> = [
        ["manage_project", "mark_as_template", { action: "mark_as_template", projectId }],
        ["manage_project", "list_templates", { action: "list_templates", org: ctx.owner }],
        [
          "manage_project",
          "copy_from_template",
          {
            action: "copy_from_template",
            projectId,
            targetOwner: ctx.owner,
            title: tagged(ctx, "Copy"),
          },
        ],
        [
          "manage_project",
          "link_to_team",
          { action: "link_to_team", projectId, org: ctx.owner, teamSlug: "seed-no-team" },
        ],
        [
          "manage_project",
          "unlink_from_team",
          { action: "unlink_from_team", projectId, org: ctx.owner, teamSlug: "seed-no-team" },
        ],
        ["manage_project", "list_linked_teams", { action: "list_linked_teams", projectId }],
        [
          "manage_project",
          "set_collaborators (team)",
          {
            action: "set_collaborators",
            projectId,
            collaborators: [{ teamSlug: "seed-no-team", role: "READER" }],
          },
        ],
        [
          "manage_project",
          "set_collaborators (unknown user)",
          {
            action: "set_collaborators",
            projectId,
            collaborators: [
              { userLogin: `seed-no-such-user-${ctx.runId.replace(/\D/g, "")}`, role: "READER" },
            ],
          },
        ],
      ];
      for (const [tool, name, args] of refusals) {
        await checks.run(`user-owned project: ${name} is a typed refusal`, async () => {
          expectTyped(await send(ctx, tool, args));
        });
      }
      // GitHub's unmarkProjectV2AsTemplate is idempotent: on a project that is no template it
      // succeeds and leaves it one, so the product answers an outcome, not a refusal.
      await checks.run(
        "user-owned project: unmark_as_template succeeds idempotently and leaves it no template",
        async () => {
          const done = await act(ctx, "manage_project", {
            action: "unmark_as_template",
            projectId,
          });
          if (dataOf(done, "unmark_as_template").isTemplate !== false) {
            throw new Error(`unmark_as_template answered ${JSON.stringify(done.data)}`);
          }
        }
      );
    } else {
      await orgChecks(ctx, checks, projectId);
    }
    checks.finish();
  },
});

/** Organization-owned scratch: template flag, copy, team links. Everything restores. */
async function orgChecks(ctx: SeedContext, checks: Checks, projectId: string): Promise<void> {
  await checks.run(
    "mark_as_template/list_templates/copy_from_template/unmark_as_template",
    async () => {
      const templatesOf = async () =>
        (
          await listAll(ctx, "manage_project", {
            action: "list_templates",
            org: ctx.owner,
            limit: 100,
          })
        ).items.map((t) => t.id);
      let marked = false;
      let unmarked: Outcome | undefined;
      try {
        const flag = dataOf(
          await act(ctx, "manage_project", { action: "mark_as_template", projectId }),
          "mark_as_template"
        );
        marked = true;
        if (flag.isTemplate !== true)
          throw new Error(`mark_as_template answered ${JSON.stringify(flag)}`);
        await pollUntil("template listed", templatesOf, (ids) => ids.includes(projectId));
        const copyTitle = tagged(ctx, "Template copy");
        ctx.manifest.intend({ domain: "project-coverage", kind: "project", tag: copyTitle });
        const copy = dataOf(
          await act(ctx, "manage_project", {
            action: "copy_from_template",
            projectId,
            targetOwner: ctx.owner,
            title: copyTitle,
          }),
          "copy_from_template"
        );
        const copyId = str(copy.id, "copied project id");
        ctx.manifest.record({
          domain: "project-coverage",
          kind: "project",
          id: copyId,
          tag: copyTitle,
          cleanup: { tool: "manage_project", args: { action: "delete", projectId: copyId } },
        });
        if (copy.title !== copyTitle || copyId === projectId) {
          throw new Error(`copy_from_template answered ${JSON.stringify(copy).slice(0, 300)}`);
        }
        // delete previews first: the copy must survive a dryRun
        const preview = dataOf(
          await act(ctx, "manage_project", { action: "delete", projectId: copyId, dryRun: true }),
          "delete dryRun"
        );
        if (preview.dryRun !== true)
          throw new Error(`delete dryRun answered ${JSON.stringify(preview)}`);
        await entity(ctx, "manage_project", { action: "get", projectId: copyId });
      } finally {
        if (marked) {
          unmarked = await act(ctx, "manage_project", { action: "unmark_as_template", projectId });
        }
      }
      if (unmarked && dataOf(unmarked, "unmark_as_template").isTemplate !== false) {
        throw new Error(`unmark_as_template answered ${JSON.stringify(unmarked.data)}`);
      }
      await pollUntil(
        "unmarked project leaves the template list",
        templatesOf,
        (ids) => !ids.includes(projectId)
      );
    }
  );

  await checks.run("link_to_team/list_linked_teams/unlink_from_team", async () => {
    const teams = await gh(await githubToken(), "GET", `/orgs/${ctx.owner}/teams?per_page=1`);
    const slug = Array.isArray(teams) && isRecord(teams[0]) ? teams[0].slug : undefined;
    if (typeof slug !== "string") {
      ctx.log(`org ${ctx.owner} has no team: team links not exercised`);
      return;
    }
    const slugsOf = async () =>
      (await listAll(ctx, "manage_project", { action: "list_linked_teams", projectId })).items.map(
        (t) => t.slug
      );
    let linked = false;
    try {
      const team = dataOf(
        await act(ctx, "manage_project", {
          action: "link_to_team",
          projectId,
          org: ctx.owner,
          teamSlug: slug,
        }),
        "link_to_team"
      );
      linked = true;
      if (team.slug !== slug) throw new Error(`link_to_team answered ${JSON.stringify(team)}`);
      await pollUntil("linked team listed", slugsOf, (s) => s.includes(slug));
    } finally {
      if (linked)
        await act(ctx, "manage_project", {
          action: "unlink_from_team",
          projectId,
          org: ctx.owner,
          teamSlug: slug,
        });
    }
    await pollUntil("unlinked team leaves the list", slugsOf, (s) => !s.includes(slug));
  });

  await checks.run("set_collaborators refuses an unknown user with a typed code", async () => {
    expectTyped(
      await send(ctx, "manage_project", {
        action: "set_collaborators",
        projectId,
        org: ctx.owner,
        collaborators: [
          { userLogin: `seed-no-such-user-${ctx.runId.replace(/\D/g, "")}`, role: "READER" },
        ],
      })
    );
  });
}
