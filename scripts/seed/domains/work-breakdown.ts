import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { type IssueRef, need, put } from "../state";

/**
 * Work breakdown: the PM turns the Instant Refunds PRD into a PRD issue,
 * epics, stories and tasks (native sub-issue hierarchy PRD > Epic > Story >
 * Task), ranks tasks with project fields, wires native blockers, files draft
 * spikes (one converted to an issue in the full tier), comments, and puts
 * everything on the project board.
 *
 * Mutations on the project are strictly serial (GitHub answers "temporary
 * conflict" under concurrency); the project item listing is eventually
 * consistent, so one gate runs after every add_item and before read-back.
 */

type Tier = SeedContext["tier"];

const PRIORITY_NAMES = ["P0", "P1", "P2"] as const;
const PRIORITY_LABELS: Record<(typeof PRIORITY_NAMES)[number], string> = {
  P0: "priority:high",
  P1: "priority:medium",
  P2: "priority:low",
};
const WORKSTREAMS = ["API", "Ledger", "Notify"] as const;
const POINTS = [1, 2, 3, 5, 8];

function str(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`expected ${what} to be a non-empty string, got ${JSON.stringify(value)}`);
  }
  return value;
}

function int(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`expected ${what} to be an integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

function rec(value: unknown, what: string): Json {
  if (!isRecord(value)) throw new Error(`expected ${what} to be an object, got ${typeof value}`);
  return value;
}

/** A list answer may be a bare array or wrapped under one of `keys`. */
function listOf(data: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of keys) {
      const inner = data[key];
      if (Array.isArray(inner)) return inner;
    }
  }
  throw new Error(
    `expected a list${keys.length ? ` (or {${keys.join("|")}})` : ""}, got ${JSON.stringify(data).slice(0, 300)}`
  );
}

function sameSet(actual: Iterable<number>, expected: Iterable<number>): boolean {
  const a = [...new Set(actual)].sort((x, y) => x - y);
  const e = [...new Set(expected)].sort((x, y) => x - y);
  return a.length === e.length && a.every((n, i) => n === e[i]);
}

interface Plan {
  prd: { title: string };
  epics: { title: string; milestone: "mvp" | "ga" }[];
  /** index of the epic each story hangs under */
  stories: { title: string; epic: number }[];
  /** parent: index into stories (full) or epics (smoke) */
  tasks: { title: string; parent: number; workstream: (typeof WORKSTREAMS)[number] }[];
  /** [blocked task index, blocking task index] in creation order, root blocker first */
  blockers: [number, number][];
  /** task indexes of the chain, root blocker first */
  chain: number[];
  tasksUnderStories: boolean;
}

function buildPlan(tier: Tier): Plan {
  if (tier === "smoke") {
    return {
      prd: { title: "PRD: Instant Refunds" },
      epics: [{ title: "Epic: Refund API", milestone: "mvp" }],
      stories: [],
      tasks: [
        { title: "Task: POST /refunds endpoint", parent: 0, workstream: "API" },
        { title: "Task: Refund idempotency keys", parent: 0, workstream: "API" },
        { title: "Task: Refund status webhook", parent: 0, workstream: "API" },
      ],
      blockers: [[2, 1]],
      chain: [1, 2],
      tasksUnderStories: false,
    };
  }
  const epics: Plan["epics"] = [
    { title: "Epic: Refund API", milestone: "mvp" },
    { title: "Epic: Ledger and Notifications", milestone: "ga" },
  ];
  const stories: Plan["stories"] = [
    { title: "Story: Request an instant refund", epic: 0 },
    { title: "Story: Refund eligibility rules", epic: 0 },
    { title: "Story: Refund status API", epic: 0 },
    { title: "Story: Ledger reversal entries", epic: 1 },
    { title: "Story: Reconcile refunds nightly", epic: 1 },
    { title: "Story: Notify customer of refund", epic: 1 },
  ];
  const taskTitles = [
    "Task: POST /refunds endpoint",
    "Task: Refund request validation",
    "Task: Eligibility window check",
    "Task: Fraud-risk gate",
    "Task: GET /refunds/{id}",
    "Task: Refund status webhook",
    "Task: Ledger reversal writer",
    "Task: Ledger idempotent replay",
    "Task: Nightly reconciliation job",
    "Task: Reconciliation drift report",
    "Task: Refund email template",
    "Task: Push notification on refund",
  ];
  const workstreamFor = (storyIdx: number): (typeof WORKSTREAMS)[number] =>
    storyIdx < 3 ? "API" : storyIdx < 5 ? "Ledger" : "Notify";
  return {
    prd: { title: "PRD: Instant Refunds" },
    epics,
    stories,
    tasks: taskTitles.map((title, i) => ({
      title,
      parent: Math.floor(i / 2),
      workstream: workstreamFor(Math.floor(i / 2)),
    })),
    // Chain T10 > T11 > T12 (root blocker first) plus three single edges.
    blockers: [
      [10, 9],
      [11, 10],
      [5, 4],
      [7, 6],
      [8, 1],
    ],
    chain: [9, 10, 11],
    tasksUnderStories: true,
  };
}

export const domain = defineDomain({
  name: "work-breakdown",
  dependsOn: ["labels-milestones", "project"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 110, full: 380 },
  async run(ctx) {
    const { owner, repo } = ctx;
    const call = ctx.client.call.bind(ctx.client);
    const plan = buildPlan(ctx.tier);

    const runTag = need(ctx.shared, "labels.runTag");
    const knownLabels = new Set(need(ctx.shared, "labels.all"));
    const milestones = {
      mvp: need(ctx.shared, "milestones.mvp"),
      ga: need(ctx.shared, "milestones.ga"),
    };
    const projectId = need(ctx.shared, "project.id");
    const fieldIds = need(ctx.shared, "project.fieldIds");
    const priorityField = fieldIds.Priority;
    const pointsField = fieldIds.Points;
    if (!priorityField || !pointsField) {
      throw new Error(
        `project.fieldIds must hold "Priority" and "Points"; got ${Object.keys(fieldIds).join(", ") || "none"}`
      );
    }
    const workstreamField = ctx.tier === "full" ? fieldIds.Workstream : undefined;

    // Labels missing from the repo are silently dropped by the product, so only
    // request ones that exist, and read every issue back to assert them.
    const labelsFor = (...wanted: string[]): string[] => [
      runTag,
      ...wanted.filter((l) => knownLabels.has(l)),
    ];
    const expectedLabels = new Map<number, string[]>();

    // ── 1. Issues ─────────────────────────────────────────────────────
    async function createIssue(
      step: string,
      title: string,
      body: string,
      kindLabel: string,
      extra: { milestone?: "mvp" | "ga"; labels?: string[] } = {}
    ): Promise<IssueRef> {
      const labels = labelsFor(kindLabel, ...(extra.labels ?? []));
      const milestone = extra.milestone ? milestones[extra.milestone] : undefined;
      if (milestone && !milestone.nodeId) {
        throw new Error(
          `milestone ${milestone.title} has no node id; manage_issues/create needs one`
        );
      }
      const { data } = await call("manage_issues", {
        action: "create",
        title: tagged(ctx, title),
        description: `${body}\n\nSeed run: ${ctx.runId}`,
        labels,
        ...(milestone ? { milestoneId: milestone.nodeId } : {}),
        idempotencyKey: stepKey(ctx, step),
      });
      const issue = rec(data, `manage_issues/create ${step}`);
      const ref: IssueRef = {
        number: int(issue.number, `${step} number`),
        nodeId: str(issue.id, `${step} node id`),
        title: str(issue.title, `${step} title`),
      };
      expectedLabels.set(ref.number, labels);
      ctx.manifest.record({
        domain: "work-breakdown",
        kind: "issue",
        id: ref.nodeId ?? String(ref.number),
        number: ref.number,
        nodeId: ref.nodeId,
        url: typeof issue.url === "string" ? issue.url : undefined,
        cleanup: {
          tool: "manage_issues",
          args: { action: "update", issueId: String(ref.number), status: "closed" },
        },
      });
      return ref;
    }

    const prd = await createIssue(
      "prd",
      plan.prd.title,
      "Customers need refunds in seconds, not days. This PRD scopes Instant Refunds for Acme Payments: request, eligibility, ledger reversal and notification.",
      "prd",
      { milestone: "mvp" }
    );
    const epics: IssueRef[] = [];
    for (const [i, e] of plan.epics.entries()) {
      epics.push(
        await createIssue(
          `epic-${i + 1}`,
          e.title,
          `Epic ${i + 1} of the Instant Refunds PRD (#${prd.number}).`,
          "epic",
          {
            milestone: e.milestone,
          }
        )
      );
    }
    const stories: IssueRef[] = [];
    for (const [i, s] of plan.stories.entries()) {
      stories.push(
        await createIssue(
          `story-${i + 1}`,
          s.title,
          `User story ${i + 1} under epic #${epics[s.epic].number}.`,
          "story",
          { labels: [i < 3 ? "phase:1" : "phase:2"] }
        )
      );
    }
    const tasks: IssueRef[] = [];
    const chainSet = new Set(plan.chain);
    for (const [i, t] of plan.tasks.entries()) {
      const priority = PRIORITY_NAMES[i % PRIORITY_NAMES.length];
      tasks.push(
        await createIssue(
          `task-${i + 1}`,
          t.title,
          `Implementation task ${i + 1}. Acceptance: behaviour covered by tests and documented.`,
          "task",
          {
            labels: [
              PRIORITY_LABELS[priority],
              ...(chainSet.has(i) ? ["blocked-demo"] : []),
              ...(ctx.tier === "full" ? [i < 6 ? "phase:1" : "phase:2"] : []),
            ],
          }
        )
      );
    }
    put(ctx.shared, "work.prd", prd);
    put(ctx.shared, "work.epics", epics);
    put(ctx.shared, "work.stories", stories);
    put(ctx.shared, "work.tasks", tasks);
    ctx.log(
      `created ${1 + epics.length + stories.length + tasks.length} issues (PRD #${prd.number})`
    );

    // ── 2. Project items (serial) + eventual-consistency gate ─────────
    const all: IssueRef[] = [prd, ...epics, ...stories, ...tasks];
    for (const issue of all) {
      const { data } = await call("manage_project", {
        action: "add_item",
        projectId,
        contentId: issue.nodeId,
        contentType: "issue",
      });
      issue.itemId = str(rec(data, `add_item #${issue.number}`).id, `item id of #${issue.number}`);
      ctx.manifest.record({
        domain: "work-breakdown",
        kind: "project-item",
        id: issue.itemId,
        number: issue.number,
        nodeId: issue.itemId,
      });
    }
    put(ctx.shared, "work.prd", prd);
    put(ctx.shared, "work.epics", epics);
    put(ctx.shared, "work.stories", stories);
    put(ctx.shared, "work.tasks", tasks);

    const listItems = async (): Promise<Json[]> => {
      const { data } = await call("manage_project", {
        action: "list_items",
        projectId,
        limit: 100,
      });
      return listOf(data, "items").map((item, i) => rec(item, `list_items[${i}]`));
    };
    const wantedNodes = new Set(all.map((i) => i.nodeId));
    await pollUntil(
      "project item listing shows every added issue",
      listItems,
      (items) => {
        const seen = new Set(items.map((it) => it.contentId));
        return [...wantedNodes].every((n) => seen.has(n));
      },
      { initialDelayMs: 3_000 }
    );

    // ── 3. Sub-issue hierarchy: PRD > Epic > Story > Task ─────────────
    const edges: { parent: IssueRef; child: IssueRef }[] = [];
    for (const epic of epics) edges.push({ parent: prd, child: epic });
    if (plan.tasksUnderStories) {
      for (const [i, s] of plan.stories.entries())
        edges.push({ parent: epics[s.epic], child: stories[i] });
      for (const [i, t] of plan.tasks.entries())
        edges.push({ parent: stories[t.parent], child: tasks[i] });
    } else {
      for (const [i, t] of plan.tasks.entries())
        edges.push({ parent: epics[t.parent], child: tasks[i] });
    }
    for (const [i, edge] of edges.entries()) {
      await call("manage_issues", {
        action: "add_sub_issue",
        owner,
        repo,
        parentIssueNumber: edge.parent.number,
        subIssueNumber: edge.child.number,
        idempotencyKey: stepKey(ctx, `sub-${i + 1}`),
      });
    }

    // ── 4. Project field values per task (serial) ─────────────────────
    const expectedFields = new Map<
      number,
      { Priority: string; Points: number; Workstream?: string }
    >();
    for (const [i, task] of tasks.entries()) {
      const itemId = task.itemId;
      const expected = {
        Priority: PRIORITY_NAMES[i % PRIORITY_NAMES.length] as string,
        Points: POINTS[i % POINTS.length],
        ...(workstreamField ? { Workstream: plan.tasks[i].workstream as string } : {}),
      };
      expectedFields.set(task.number, expected);
      const set = (fieldId: string, value: unknown) =>
        call("manage_project", { action: "set_field_value", projectId, itemId, fieldId, value });
      await set(priorityField, expected.Priority);
      await set(pointsField, expected.Points);
      if (workstreamField && expected.Workstream) await set(workstreamField, expected.Workstream);
    }

    // ── 5. Native blockers, root blocker first ────────────────────────
    for (const [blockedIdx, blockerIdx] of plan.blockers) {
      await call("manage_issues", {
        action: "add_blocker",
        issueId: String(tasks[blockedIdx].number),
        blockingIssueId: String(tasks[blockerIdx].number),
      });
    }
    put(
      ctx.shared,
      "work.blockedChain",
      plan.chain.map((i) => tasks[i].number)
    );

    // ── 6. Comments and draft issues ──────────────────────────────────
    const commentTargets =
      ctx.tier === "full" ? [prd, epics[0], epics[1], tasks[0], tasks[1], tasks[2]] : [prd];
    const comments: { issue: number; id: number; body: string }[] = [];
    for (const [i, target] of commentTargets.entries()) {
      const body = `Design note ${i + 1} for #${target.number} (seed ${ctx.runId}): edge cases reviewed with Risk and Support.`;
      const { data } = await call("manage_issues", {
        action: "create_comment",
        issueNumber: target.number,
        body,
        idempotencyKey: stepKey(ctx, `comment-${i + 1}`),
      });
      const id = int(rec(data, "create_comment").id, "comment id");
      comments.push({ issue: target.number, id, body });
      ctx.manifest.record({
        domain: "work-breakdown",
        kind: "comment",
        id: String(id),
        number: target.number,
        cleanup: { tool: "manage_issues", args: { action: "delete_comment", commentId: id } },
      });
    }
    // An edit proves update_comment; the read-back below asserts the new text.
    const edited = comments[0];
    edited.body = `${edited.body} (edited by PM)`;
    await call("manage_issues", {
      action: "update_comment",
      commentId: edited.id,
      body: edited.body,
    });

    interface Draft {
      itemId: string;
      draftIssueId: string;
    }
    const draft = async (step: string, title: string): Promise<Draft> => {
      const { data } = await call("manage_issues", {
        action: "create_draft",
        projectId,
        title: tagged(ctx, title),
        body: "Time-boxed investigation; convert to an issue if it proves feasible.",
        idempotencyKey: stepKey(ctx, step),
      });
      const created = rec(data, `create_draft ${step}`);
      const d = {
        itemId: str(created.itemId, "draft project item id"),
        draftIssueId: str(created.draftIssueId, "draft issue id"),
      };
      if (!d.itemId.startsWith("PVTI_") || !d.draftIssueId.startsWith("DI_")) {
        throw new Error(`create_draft: expected PVTI_/DI_ ids, observed ${JSON.stringify(d)}`);
      }
      ctx.manifest.record({
        domain: "work-breakdown",
        kind: "draft-issue",
        id: d.itemId,
        nodeId: d.draftIssueId,
        cleanup: {
          tool: "manage_issues",
          args: { action: "delete_draft", projectId, itemId: d.itemId },
        },
      });
      return d;
    };
    const spikeA = await draft("draft-1", "Spike: card-network refund rails");
    const newTitle = tagged(ctx, "Spike: card-network refund rails (scoped)");
    const { data: updatedDraft } = await call("manage_issues", {
      action: "update_draft",
      draftIssueId: spikeA.draftIssueId,
      title: newTitle,
    });
    const draftTitle = str(rec(updatedDraft, "update_draft").title, "updated draft title");
    if (draftTitle !== newTitle) {
      throw new Error(`update_draft: expected title "${newTitle}", observed "${draftTitle}"`);
    }
    if (ctx.tier === "full") {
      // The spike proved feasible: the PM converts it to a real issue.
      const spikeB = await draft("draft-2", "Spike: real-time payout partner SLAs");
      const { data: convertedData } = await call("manage_issues", {
        action: "convert_draft",
        itemId: spikeB.itemId,
        owner: ctx.owner,
        repo: ctx.repo,
      });
      const converted = rec(convertedData, "convert_draft");
      const issueNumber = int(converted.issueNumber, "converted issue number");
      ctx.manifest.record({
        domain: "work-breakdown",
        kind: "issue",
        id: str(converted.issueId, "converted issue id"),
        number: issueNumber,
        cleanup: {
          tool: "manage_issues",
          args: { action: "update", issueId: String(issueNumber), status: "closed" },
        },
      });
      // A spike that did not pan out is deleted from the board.
      const spikeC = await draft("draft-3", "Spike: chargeback auto-dispute");
      const { data: deleted } = await call("manage_issues", {
        action: "delete_draft",
        projectId,
        itemId: spikeC.itemId,
      });
      if (rec(deleted, "delete_draft").success !== true) {
        throw new Error(`delete_draft: expected success=true, observed ${JSON.stringify(deleted)}`);
      }
    }

    // ── 7. Read-back verification through the product ─────────────────
    // Issues exist with the expected labels and milestone state.
    for (const issue of all) {
      const { data } = await call("manage_issues", {
        action: "get",
        issueId: String(issue.number),
      });
      const got = rec(data, `get #${issue.number}`);
      const labels = Array.isArray(got.labels)
        ? got.labels.filter((l): l is string => typeof l === "string")
        : [];
      const missing = (expectedLabels.get(issue.number) ?? []).filter((l) => !labels.includes(l));
      if (missing.length > 0) {
        throw new Error(
          `issue #${issue.number}: labels missing after create: expected ${JSON.stringify(expectedLabels.get(issue.number))}, observed ${JSON.stringify(labels)}`
        );
      }
    }

    // Sub-issue tree: every parent lists exactly its children; a task knows its parent.
    const children = new Map<number, number[]>();
    for (const e of edges)
      children.set(e.parent.number, [...(children.get(e.parent.number) ?? []), e.child.number]);
    for (const [parentNumber, expectedChildren] of children) {
      const { data } = await call("manage_issues", {
        action: "list_sub_issues",
        owner,
        repo,
        issueNumber: parentNumber,
        first: 50,
      });
      const listed = listOf(rec(data, `list_sub_issues #${parentNumber}`).subIssues).map((s, i) =>
        int(rec(s, `subIssues[${i}]`).number, "sub-issue number")
      );
      if (!sameSet(listed, expectedChildren)) {
        throw new Error(
          `sub-issues of #${parentNumber}: expected ${JSON.stringify(expectedChildren)}, observed ${JSON.stringify(listed)}`
        );
      }
    }
    const probe = edges[edges.length - 1];
    const { data: parentData } = await call("manage_issues", {
      action: "get_parent_issue",
      owner,
      repo,
      issueNumber: probe.child.number,
    });
    const parent = rec(parentData, "get_parent_issue").parent;
    const parentNumber = isRecord(parent) ? parent.number : undefined;
    if (parentNumber !== probe.parent.number) {
      throw new Error(
        `get_parent_issue #${probe.child.number}: expected parent #${probe.parent.number}, observed ${JSON.stringify(parent)}`
      );
    }

    // Dependencies: blocked_by per blocked task, blocking on the chain root.
    const expectedBlockedBy = new Map<number, number[]>();
    for (const [blockedIdx, blockerIdx] of plan.blockers) {
      const n = tasks[blockedIdx].number;
      expectedBlockedBy.set(n, [...(expectedBlockedBy.get(n) ?? []), tasks[blockerIdx].number]);
    }
    for (const [issueNumber, expected] of expectedBlockedBy) {
      const { data } = await call("manage_issues", {
        action: "list_dependencies",
        issueId: String(issueNumber),
        dependencyDirection: "blocked_by",
      });
      const listed = listOf(data, "dependencies").map((d, i) =>
        int(rec(d, `dependency[${i}]`).blockingIssueNumber, "blockingIssueNumber")
      );
      if (!sameSet(listed, expected)) {
        throw new Error(
          `blocked_by of #${issueNumber}: expected ${JSON.stringify(expected)}, observed ${JSON.stringify(listed)}`
        );
      }
    }
    const chainRoot = tasks[plan.chain[0]].number;
    const { data: blockingData } = await call("manage_issues", {
      action: "list_dependencies",
      issueId: String(chainRoot),
      dependencyDirection: "blocking",
    });
    const blockedByRoot = listOf(blockingData, "dependencies").map((d, i) =>
      int(rec(d, `blocking[${i}]`).issueNumber, "issueNumber")
    );
    const expectedBlocked = plan.blockers
      .filter(([, b]) => b === plan.chain[0])
      .map(([t]) => tasks[t].number);
    if (!sameSet(blockedByRoot, expectedBlocked)) {
      throw new Error(
        `issues blocked by chain root #${chainRoot}: expected ${JSON.stringify(expectedBlocked)}, observed ${JSON.stringify(blockedByRoot)}`
      );
    }

    // Comments persisted, including the edit.
    const byIssue = new Map<number, typeof comments>();
    for (const c of comments) byIssue.set(c.issue, [...(byIssue.get(c.issue) ?? []), c]);
    for (const [issueNumber, expected] of byIssue) {
      const { data } = await call("manage_issues", { action: "list_comments", issueNumber });
      const listed = listOf(data, "comments").map((c, i) => rec(c, `comment[${i}]`));
      for (const c of expected) {
        const found = listed.find((l) => l.id === c.id);
        if (!found) throw new Error(`comment ${c.id} missing on #${issueNumber}`);
        if (found.body !== c.body) {
          throw new Error(
            `comment ${c.id} on #${issueNumber}: expected body "${c.body}", observed "${String(found.body)}"`
          );
        }
      }
    }

    // Project board: every issue is an item; task field values readable by name.
    const items = await pollUntil("project items carry task field values", listItems, (list) =>
      tasks.every((task) => {
        const item = list.find((it) => it.contentId === task.nodeId);
        const byName =
          item && isRecord(item.fieldValuesByName) ? item.fieldValuesByName : undefined;
        return byName !== undefined && byName.Priority !== undefined && byName.Points !== undefined;
      })
    );
    for (const issue of all) {
      const item = items.find((it) => it.contentId === issue.nodeId);
      if (!item) throw new Error(`#${issue.number} is not on project ${projectId}`);
      if (item.id !== issue.itemId) {
        throw new Error(
          `#${issue.number}: expected item ${issue.itemId}, observed ${String(item.id)}`
        );
      }
    }
    for (const task of tasks) {
      const item = items.find((it) => it.contentId === task.nodeId);
      const byName = item && isRecord(item.fieldValuesByName) ? item.fieldValuesByName : {};
      const expected = expectedFields.get(task.number);
      if (!expected) continue;
      for (const [name, value] of Object.entries(expected)) {
        if (byName[name] !== value) {
          throw new Error(
            `task #${task.number} field ${name}: expected ${JSON.stringify(value)}, observed ${JSON.stringify(byName[name])}`
          );
        }
      }
    }
    ctx.log(
      `verified ${all.length} issues, ${edges.length} sub-issue links, ${plan.blockers.length} blockers, ${tasks.length} task field sets`
    );
  },
});
