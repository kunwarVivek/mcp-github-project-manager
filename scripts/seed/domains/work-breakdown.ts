import {
  act,
  dataOf,
  entity,
  expectCode,
  int,
  listAll,
  listPage,
  outcome,
  send,
  str,
} from "../journeys/support";
import { isRecord, type Json, type RawReply } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { type IssueRef, need, put } from "../state";
import { Checks, expectNotFound, expectTyped } from "./project";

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
  estimatePoints: { smoke: 110, full: 220 },
  async run(ctx) {
    const { owner, repo } = ctx;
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

    // The fixture requests only labels that exist and reads every issue back to assert
    // them. What the product does with an UNKNOWN label is asserted on its own, in
    // work-breakdown-coverage (bug 2pt.8): this domain must not depend on it.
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
      const issue = dataOf(
        await act(ctx, "manage_issues", {
          action: "create",
          title: tagged(ctx, title),
          description: `${body}\n\nSeed run: ${ctx.runId}`,
          labels,
          ...(milestone ? { milestoneId: milestone.nodeId } : {}),
          idempotencyKey: stepKey(ctx, step),
        }),
        `manage_issues/create ${step}`
      );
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
      const added = dataOf(
        await act(ctx, "manage_project", {
          action: "add_item",
          projectId,
          contentId: issue.nodeId,
          contentType: "issue",
        }),
        `add_item #${issue.number}`
      );
      issue.itemId = str(added.id, `item id of #${issue.number}`);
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

    // The detail view carries the field values by name (summary calls them `fields`).
    const listItems = async (): Promise<Json[]> =>
      (
        await listAll(ctx, "manage_project", {
          action: "list_items",
          projectId,
          limit: 100,
          view: "detail",
        })
      ).items;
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
      await act(ctx, "manage_issues", {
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
        act(ctx, "manage_project", {
          action: "set_field_value",
          projectId,
          itemId,
          fieldId,
          value,
        });
      await set(priorityField, expected.Priority);
      await set(pointsField, expected.Points);
      if (workstreamField && expected.Workstream) await set(workstreamField, expected.Workstream);
    }

    // ── 5. Native blockers, root blocker first ────────────────────────
    for (const [blockedIdx, blockerIdx] of plan.blockers) {
      await act(ctx, "manage_issues", {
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
      const posted = dataOf(
        await act(ctx, "manage_issues", {
          action: "create_comment",
          issueNumber: target.number,
          body,
          idempotencyKey: stepKey(ctx, `comment-${i + 1}`),
        }),
        "create_comment"
      );
      const id = int(posted.id, "comment id");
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
    await act(ctx, "manage_issues", {
      action: "update_comment",
      commentId: edited.id,
      body: edited.body,
    });

    interface Draft {
      itemId: string;
      draftIssueId: string;
    }
    const draft = async (step: string, title: string): Promise<Draft> => {
      const created = dataOf(
        await act(ctx, "manage_issues", {
          action: "create_draft",
          projectId,
          title: tagged(ctx, title),
          body: "Time-boxed investigation; convert to an issue if it proves feasible.",
          idempotencyKey: stepKey(ctx, step),
        }),
        `create_draft ${step}`
      );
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
    const updatedDraft = dataOf(
      await act(ctx, "manage_issues", {
        action: "update_draft",
        draftIssueId: spikeA.draftIssueId,
        title: newTitle,
      }),
      "update_draft"
    );
    const draftTitle = str(updatedDraft.title, "updated draft title");
    if (draftTitle !== newTitle) {
      throw new Error(`update_draft: expected title "${newTitle}", observed "${draftTitle}"`);
    }
    if (ctx.tier === "full") {
      // The spike proved feasible: the PM converts it to a real issue.
      const spikeB = await draft("draft-2", "Spike: real-time payout partner SLAs");
      const converted = dataOf(
        await act(ctx, "manage_issues", {
          action: "convert_draft",
          itemId: spikeB.itemId,
          owner: ctx.owner,
          repo: ctx.repo,
        }),
        "convert_draft"
      );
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
      const deleted = dataOf(
        await act(ctx, "manage_issues", {
          action: "delete_draft",
          projectId,
          itemId: spikeC.itemId,
        }),
        "delete_draft"
      );
      if (deleted.success !== true) {
        throw new Error(`delete_draft: expected success=true, observed ${JSON.stringify(deleted)}`);
      }
    }

    // ── 7. Read-back verification through the product ─────────────────
    // Issues exist with the expected labels and milestone state.
    for (const issue of all) {
      const got = await entity(ctx, "manage_issues", {
        action: "get",
        issueId: String(issue.number),
      });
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
      const { items: subIssues } = await listAll(ctx, "manage_issues", {
        action: "list_sub_issues",
        owner,
        repo,
        issueNumber: parentNumber,
        limit: 50,
      });
      const listed = subIssues.map((s) => int(s.number, "sub-issue number"));
      if (!sameSet(listed, expectedChildren)) {
        throw new Error(
          `sub-issues of #${parentNumber}: expected ${JSON.stringify(expectedChildren)}, observed ${JSON.stringify(listed)}`
        );
      }
    }
    const probe = edges[edges.length - 1];
    const parent = (
      await entity(ctx, "manage_issues", {
        action: "get_parent_issue",
        owner,
        repo,
        issueNumber: probe.child.number,
      })
    ).parent;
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
      const { items: edges } = await listAll(ctx, "manage_issues", {
        action: "list_dependencies",
        issueId: String(issueNumber),
        dependencyDirection: "blocked_by",
        view: "detail",
      });
      const listed = edges.map((d) => int(d.blockingIssueNumber, "blockingIssueNumber"));
      if (!sameSet(listed, expected)) {
        throw new Error(
          `blocked_by of #${issueNumber}: expected ${JSON.stringify(expected)}, observed ${JSON.stringify(listed)}`
        );
      }
    }
    const chainRoot = tasks[plan.chain[0]].number;
    const { items: blockingEdges } = await listAll(ctx, "manage_issues", {
      action: "list_dependencies",
      issueId: String(chainRoot),
      dependencyDirection: "blocking",
      view: "detail",
    });
    const blockedByRoot = blockingEdges.map((d) => int(d.issueNumber, "issueNumber"));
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
      const { items: listed } = await listAll(ctx, "manage_issues", {
        action: "list_comments",
        issueNumber,
        view: "detail",
      });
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
        const byName = item && isRecord(item.fields) ? item.fields : undefined;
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
      const byName = item && isRecord(item.fields) ? item.fields : {};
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

// ---------------------------------------------------------------------------
// work-breakdown-coverage: actions the happy path never calls, on scratch entities
// ---------------------------------------------------------------------------

const DIGITS = (runId: string): string => runId.replace(/\D/g, "");

/**
 * Bug 2pt.8: a label that does not exist is refused, not dropped. The outcome is ok:false
 * LABEL_NOT_FOUND, carries the issue that WAS written in `data`, lists one failure per
 * dropped label (target = the label name) and recommends manage_labels create.
 */
function expectLabelNotFound(res: RawReply, label: string): void {
  const what = `${res.tool}/${res.action}`;
  const result = outcome(res);
  if (result.ok) throw new Error(`${what} dropped "${label}" silently: ok:true`);
  if (result.code !== "LABEL_NOT_FOUND") {
    throw new Error(`${what} should be refused LABEL_NOT_FOUND, got ${result.code}`);
  }
  if (!isRecord(result.data) || typeof result.data.number !== "number") {
    throw new Error(`${what} LABEL_NOT_FOUND must carry the written issue in data`);
  }
  const targets = result.failures.map((f) => f.target);
  if (targets.length !== 1 || targets[0] !== label) {
    throw new Error(
      `${what} failures should name exactly ${label}, got ${JSON.stringify(targets)}`
    );
  }
  if (!result.nextActions.some((n) => n.tool === "manage_labels" && n.args.action === "create")) {
    throw new Error(`${what} should recommend manage_labels create`);
  }
}

export const coverage = defineDomain({
  name: "work-breakdown-coverage",
  dependsOn: ["work-breakdown"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 60, full: 60 },
  async run(ctx) {
    const { owner, repo } = ctx;
    const projectId = need(ctx.shared, "project.id");
    const fieldIds = need(ctx.shared, "project.fieldIds");
    const pointsField = fieldIds.Points;
    if (!pointsField) throw new Error("project.fieldIds must hold Points");
    const checks = new Checks(ctx);
    const digits = DIGITS(ctx.runId);

    // A scratch issue: untagged by label (so no board, pool or digest picks it up), found by its title tag.
    const scratchIssue = async (step: string, title: string): Promise<IssueRef> => {
      const created = dataOf(
        await act(ctx, "manage_issues", {
          action: "create",
          title: tagged(ctx, title),
          description: `Seed ${ctx.runId}: scratch issue for coverage (${step})`,
          idempotencyKey: stepKey(ctx, `cov-${step}`),
        }),
        `manage_issues/create ${step}`
      );
      const ref: IssueRef = {
        number: int(created.number, `${step} number`),
        nodeId: str(created.id, `${step} node id`),
        title: str(created.title, `${step} title`),
      };
      ctx.manifest.record({
        domain: "work-breakdown-coverage",
        kind: "issue",
        id: ref.nodeId ?? String(ref.number),
        number: ref.number,
        nodeId: ref.nodeId,
        cleanup: {
          tool: "manage_issues",
          args: { action: "update", issueId: String(ref.number), status: "closed" },
        },
      });
      return ref;
    };

    // --- project items: draft issues are items that need no issue ---------
    const draft = async (step: string, title: string, removedLater: boolean) => {
      const created = dataOf(
        await act(ctx, "manage_issues", {
          action: "create_draft",
          projectId,
          title: tagged(ctx, title),
          body: "Board lab item.",
          idempotencyKey: stepKey(ctx, `cov-${step}`),
        }),
        `create_draft ${step}`
      );
      const itemId = str(created.itemId, "draft item id");
      ctx.manifest.record({
        domain: "work-breakdown-coverage",
        kind: "draft-issue",
        id: itemId,
        nodeId: str(created.draftIssueId, "draft issue id"),
        ...(removedLater
          ? { cascade: "project" as const }
          : {
              cleanup: {
                tool: "manage_issues",
                args: { action: "delete_draft", projectId, itemId },
              },
            }),
      });
      return itemId;
    };
    const itemsNow = async (): Promise<string[]> =>
      (
        await listAll(ctx, "manage_project", { action: "list_items", projectId, limit: 100 })
      ).items.map((i) => String(i.id));

    let itemA = "";
    let itemB = "";
    await checks.run("board lab: two draft items appear on the board", async () => {
      itemA = await draft("board-a", "Board lab A", false);
      itemB = await draft("board-b", "Board lab B", true);
      await pollUntil(
        "both lab items listed",
        itemsNow,
        (ids) => ids.includes(itemA) && ids.includes(itemB),
        { initialDelayMs: 2_000 }
      );
    });

    if (itemA && itemB) {
      await checks.run("set/get/clear_field_value: the value follows the writes", async () => {
        // A read action answers the bare value, not an ActionOutcome (see its spec).
        const read = async () =>
          entity(ctx, "manage_project", {
            action: "get_field_value",
            projectId,
            itemId: itemA,
            fieldId: pointsField,
          });
        const before = await read();
        if (before.value !== null || before.fieldName !== "Points" || before.type !== "NUMBER") {
          throw new Error(
            `a fresh item has no Points value, but the answer names the field: ${JSON.stringify(before)}`
          );
        }
        await act(ctx, "manage_project", {
          action: "set_field_value",
          projectId,
          itemId: itemA,
          fieldId: pointsField,
          value: 5,
        });
        const set = await pollUntil("Points reads back", read, (v) => v.value === 5);
        if (set.fieldName !== "Points")
          throw new Error(`get_field_value names ${String(set.fieldName)}, expected Points`);
        await act(ctx, "manage_project", {
          action: "clear_field_value",
          projectId,
          itemId: itemA,
          fieldId: pointsField,
        });
        await pollUntil("Points cleared", read, (v) => v.value === null);
      });

      await checks.run("filter_items: only the items that match the filter", async () => {
        const drafts = async () =>
          (
            await listAll(ctx, "manage_project", {
              action: "filter_items",
              projectId,
              filter: { type: "DraftIssue" },
              limit: 100,
            })
          ).items.map((i) => String(i.id));
        const found = await pollUntil(
          "drafts filtered",
          drafts,
          (ids) => ids.includes(itemA) && ids.includes(itemB)
        );
        const issues = (
          await listAll(ctx, "manage_project", {
            action: "filter_items",
            projectId,
            filter: { type: "Issue" },
            limit: 100,
          })
        ).items.map((i) => String(i.id));
        if (issues.includes(itemA) || issues.includes(itemB)) {
          throw new Error("filter type Issue returned draft items");
        }
        if (found.length < 2 || issues.length < 1) {
          throw new Error(
            `filter_items split the board wrongly: ${found.length} drafts, ${issues.length} issues`
          );
        }
      });

      await checks.run("update_item_position: the move is acknowledged for the item", async () => {
        // GitHub's list order is not a contract: assert what the answer promises.
        const first = dataOf(
          await act(ctx, "manage_project", {
            action: "update_item_position",
            projectId,
            itemId: itemB,
          }),
          "update_item_position first"
        );
        const after = dataOf(
          await act(ctx, "manage_project", {
            action: "update_item_position",
            projectId,
            itemId: itemA,
            afterId: itemB,
          }),
          "update_item_position after"
        );
        for (const [moved, id] of [
          [first, itemB],
          [after, itemA],
        ] as const) {
          if (moved.success !== true || moved.itemId !== id) {
            throw new Error(`update_item_position answered ${JSON.stringify(moved)} for ${id}`);
          }
        }
      });

      await checks.run(
        "archive_item/unarchive_item: archived items leave the board and come back",
        async () => {
          await act(ctx, "manage_project", { action: "archive_item", projectId, itemId: itemA });
          await pollUntil("archived item hidden", itemsNow, (ids) => !ids.includes(itemA));
          await act(ctx, "manage_project", { action: "unarchive_item", projectId, itemId: itemA });
          await pollUntil("restored item listed", itemsNow, (ids) => ids.includes(itemA));
        }
      );

      await checks.run(
        "remove_item: the item leaves the board, a second removal is refused",
        async () => {
          await act(ctx, "manage_project", { action: "remove_item", projectId, itemId: itemB });
          await pollUntil("removed item gone", itemsNow, (ids) => !ids.includes(itemB));
          const gone = await listAll(ctx, "manage_project", {
            action: "filter_items",
            projectId,
            filter: { type: "DraftIssue" },
            limit: 100,
          });
          if (gone.items.some((i) => i.id === itemB))
            throw new Error("filter_items still lists the removed item");
          expectTyped(
            await send(ctx, "manage_project", { action: "remove_item", projectId, itemId: itemB })
          );
        }
      );

      const unknownItem = "PVTI_lADOAAAAAAAAAAAAzgAAAAA";
      for (const [name, args] of [
        [
          "get_field_value",
          { action: "get_field_value", projectId, itemId: unknownItem, fieldId: pointsField },
        ],
        [
          "clear_field_value",
          { action: "clear_field_value", projectId, itemId: unknownItem, fieldId: pointsField },
        ],
        ["archive_item", { action: "archive_item", projectId, itemId: unknownItem }],
        [
          "update_item_position",
          { action: "update_item_position", projectId, itemId: unknownItem },
        ],
        ["remove_item", { action: "remove_item", projectId, itemId: unknownItem }],
      ] as Array<[string, Record<string, unknown>]>) {
        await checks.run(
          `[bug 2pt.7] manage_project/${name} on an unknown item is NOT_FOUND`,
          async () => {
            expectNotFound(await send(ctx, "manage_project", args));
          }
        );
      }
      await checks.run(
        "[bug 2pt.7] manage_issues/delete_draft on an unknown item is NOT_FOUND",
        async () => {
          expectNotFound(
            await send(ctx, "manage_issues", {
              action: "delete_draft",
              projectId,
              itemId: unknownItem,
            })
          );
        }
      );
    }

    // --- issue structure on scratch issues --------------------------------
    let parent = undefined as IssueRef | undefined;
    let first = undefined as IssueRef | undefined;
    let second = undefined as IssueRef | undefined;
    await checks.run("scratch issues exist", async () => {
      parent = await scratchIssue("parent", "Coverage parent");
      first = await scratchIssue("child-1", "Coverage child 1");
      second = await scratchIssue("child-2", "Coverage child 2");
    });
    if (parent && first && second) {
      const [p, c1, c2] = [parent, first, second];
      const children = async (): Promise<number[]> =>
        (
          await listAll(ctx, "manage_issues", {
            action: "list_sub_issues",
            owner,
            repo,
            issueNumber: p.number,
          })
        ).items.map((i) => int(i.number, "sub-issue number"));
      await checks.run(
        "reprioritize_sub_issue/remove_sub_issue: order and membership follow",
        async () => {
          for (const [i, child] of [c1, c2].entries()) {
            await act(ctx, "manage_issues", {
              action: "add_sub_issue",
              owner,
              repo,
              parentIssueNumber: p.number,
              subIssueNumber: child.number,
              idempotencyKey: stepKey(ctx, `cov-sub-${i + 1}`),
            });
          }
          const same = (got: number[], want: number[]) =>
            got.length === want.length && got.every((n, i) => n === want[i]);
          const natural = await pollUntil("both children listed", children, (n) => n.length === 2);
          const order = [c1.number, c2.number];
          if (!same(natural, order) && !same(natural, [...order].reverse())) {
            throw new Error(`list_sub_issues returned ${JSON.stringify(natural)}`);
          }
          // To the top, then after the other: the list must follow both moves.
          await act(ctx, "manage_issues", {
            action: "reprioritize_sub_issue",
            owner,
            repo,
            parentIssueNumber: p.number,
            subIssueNumber: c2.number,
          });
          await pollUntil("c2 first", children, (n) => same(n, [c2.number, c1.number]));
          await act(ctx, "manage_issues", {
            action: "reprioritize_sub_issue",
            owner,
            repo,
            parentIssueNumber: p.number,
            subIssueNumber: c2.number,
            afterIssueNumber: c1.number,
          });
          await pollUntil("c2 after c1", children, (n) => same(n, [c1.number, c2.number]));
          await act(ctx, "manage_issues", {
            action: "remove_sub_issue",
            owner,
            repo,
            parentIssueNumber: p.number,
            subIssueNumber: c1.number,
          });
          await pollUntil("c1 unlinked", children, (n) => same(n, [c2.number]));
          const orphan = await entity(ctx, "manage_issues", {
            action: "get_parent_issue",
            owner,
            repo,
            issueNumber: c1.number,
          });
          if (orphan.parent !== null)
            throw new Error(`#${c1.number} still has parent ${JSON.stringify(orphan.parent)}`);
          const stays = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(c1.number),
          });
          if (String(stays.status).toLowerCase() !== "open")
            throw new Error("remove_sub_issue closed the child");
          expectTyped(
            await send(ctx, "manage_issues", {
              action: "remove_sub_issue",
              owner,
              repo,
              parentIssueNumber: p.number,
              subIssueNumber: c1.number,
            })
          );
        }
      );

      await checks.run("add_blocker/remove_blocker: the dependency list follows", async () => {
        const blockers = async (): Promise<number[]> =>
          (
            await listAll(ctx, "manage_issues", {
              action: "list_dependencies",
              issueId: String(c1.number),
              dependencyDirection: "blocked_by",
              view: "detail",
            })
          ).items.map((d) => int(d.blockingIssueNumber, "blockingIssueNumber"));
        await act(ctx, "manage_issues", {
          action: "add_blocker",
          issueId: String(c1.number),
          blockingIssueId: String(c2.number),
        });
        await pollUntil("blocker listed", blockers, (n) => n.length === 1 && n[0] === c2.number);
        await act(ctx, "manage_issues", {
          action: "remove_blocker",
          issueId: String(c1.number),
          blockingIssueId: String(c2.number),
        });
        await pollUntil("blocker removed", blockers, (n) => n.length === 0);
        expectTyped(
          await send(ctx, "manage_issues", {
            action: "remove_blocker",
            issueId: String(c1.number),
            blockingIssueId: String(c2.number),
          }),
          "DEPENDENCY_NOT_FOUND"
        );
      });

      await checks.run("search_advanced finds the scratch issues by their run tag", async () => {
        const hits = async () =>
          (
            await listAll(ctx, "manage_issues", {
              action: "search_advanced",
              query: `repo:${owner}/${repo} is:issue in:title "${ctx.runId}" "Coverage"`,
              limit: 50,
            })
          ).items.map((i) => int(i.number, "search number"));
        const found = await pollUntil(
          "search index shows the scratch issues",
          hits,
          (n) => [p, c1, c2].every((i) => n.includes(i.number)),
          { timeoutMs: 120_000, everyMs: 5_000 }
        );
        const none = await listAll(ctx, "manage_issues", {
          action: "search_advanced",
          query: `repo:${owner}/${repo} is:issue in:title "seed-no-match-${digits}"`,
          limit: 20,
        });
        if (none.items.length !== 0)
          throw new Error(`a query nothing matches returned ${none.items.length} issues`);
        if (found.some((n) => ![p, c1, c2].map((i) => i.number).includes(n))) {
          throw new Error(
            `search for the "Coverage" scratch tag returned other issues: ${JSON.stringify(found)}`
          );
        }
      });

      await checks.run(
        "[bug 2pt.8] an unknown label is refused LABEL_NOT_FOUND on create and update",
        async () => {
          const missing = `seed-no-such-label-${digits}`;
          const failures: string[] = [];
          const created = await send(ctx, "manage_issues", {
            action: "create",
            title: tagged(ctx, "Unknown label probe"),
            description: `Seed ${ctx.runId}: unknown label probe`,
            labels: [missing],
            idempotencyKey: stepKey(ctx, "cov-unknown-label"),
          });
          const createdData =
            isRecord(created.body) && isRecord(created.body.data) ? created.body.data : undefined;
          if (typeof createdData?.number === "number") {
            ctx.manifest.record({
              domain: "work-breakdown-coverage",
              kind: "issue",
              id: String(createdData.id ?? createdData.number),
              number: createdData.number,
              cleanup: {
                tool: "manage_issues",
                args: { action: "update", issueId: String(createdData.number), status: "closed" },
              },
            });
            const got = await entity(ctx, "manage_issues", {
              action: "get",
              issueId: String(createdData.number),
            });
            if (Array.isArray(got.labels) && got.labels.includes(missing)) {
              throw new Error(
                "GitHub cannot apply a label that does not exist; the read-back lists it"
              );
            }
          }
          try {
            expectLabelNotFound(created, missing);
          } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
          }
          const updated = await send(ctx, "manage_issues", {
            action: "update",
            issueId: String(p.number),
            labels: [missing],
          });
          try {
            expectLabelNotFound(updated, missing);
          } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
          }
          if (failures.length > 0) throw new Error(failures.join("; "));
        }
      );

      await checks.run("[bug 2pt.7] manage_issues unknown issue number is NOT_FOUND", async () => {
        for (const args of [
          { action: "get", issueId: "999999" },
          { action: "update", issueId: "999999", title: "x" },
          { action: "add_blocker", issueId: "999999", blockingIssueId: String(c2.number) },
          {
            action: "remove_sub_issue",
            owner,
            repo,
            parentIssueNumber: 999999,
            subIssueNumber: c2.number,
          },
        ]) {
          expectNotFound(await send(ctx, "manage_issues", args));
        }
      });
    }

    await checks.run(
      "list_issue_types answers the organization's types, or says why it cannot",
      async () => {
        const reply = await send(ctx, "manage_issues", { action: "list_issue_types" });
        if (reply.isError) {
          // A user-owned repository has no organization issue types: a typed refusal is the contract.
          expectTyped(reply);
          return;
        }
        const page = listPage(reply.body, "manage_issues/list_issue_types");
        for (const type of page.items) {
          if (typeof type.name !== "string" || type.name === "") {
            throw new Error(`issue type without a name: ${JSON.stringify(type)}`);
          }
        }
      }
    );

    // --- milestone update on a scratch milestone --------------------------
    await checks.run("manage_milestones/update: every changed field reads back", async () => {
      const title = tagged(ctx, "Coverage milestone");
      const due = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
      const created = dataOf(
        await act(ctx, "manage_milestones", {
          action: "create",
          title,
          description: "before",
          dueDate: due,
          idempotencyKey: stepKey(ctx, "cov-milestone"),
        }),
        "manage_milestones/create"
      );
      const number = int(created.number, "milestone number");
      ctx.manifest.record({
        domain: "work-breakdown-coverage",
        kind: "milestone",
        id: String(number),
        number,
        cleanup: {
          tool: "manage_milestones",
          args: { action: "delete", milestoneId: String(number) },
        },
      });
      const milestoneId = String(number);
      const newTitle = `${title} (updated)`;
      const newDue = new Date(Date.now() + 120 * 86_400_000).toISOString().slice(0, 10);
      const updated = dataOf(
        await act(ctx, "manage_milestones", {
          action: "update",
          milestoneId,
          title: newTitle,
          description: "after",
          dueDate: newDue,
        }),
        "manage_milestones/update"
      );
      const read = async () =>
        (
          await listAll(ctx, "manage_milestones", {
            action: "list",
            status: "all",
            view: "detail",
            limit: 100,
          })
        ).items.find((m) => m.number === number);
      const got = await read();
      if (
        !got ||
        got.title !== newTitle ||
        got.description !== "after" ||
        !String(got.dueDate).startsWith(newDue)
      ) {
        throw new Error(
          `update answered ${JSON.stringify(updated).slice(0, 200)}; list shows ${JSON.stringify(got)?.slice(0, 300)}`
        );
      }
      await act(ctx, "manage_milestones", { action: "update", milestoneId, state: "closed" });
      const closed = await pollUntil(
        "milestone closed",
        read,
        (m) => m?.status !== undefined && String(m.status).toLowerCase() === "closed"
      );
      if (closed?.title !== newTitle)
        throw new Error("closing a milestone changed its other fields");
      expectCode(
        await send(ctx, "manage_milestones", { action: "update", milestoneId }),
        "NOTHING_TO_UPDATE"
      );
      expectNotFound(
        await send(ctx, "manage_milestones", {
          action: "update",
          milestoneId: "999999",
          title: "x",
        })
      );
    });

    // --- insights across roles ---------------------------------------------
    await checks.run(
      "insights/list_all: every insight, strongest first, the seeded blocked chain among them",
      async () => {
        const { items } = await listAll(ctx, "insights", {
          action: "list_all",
          projectId,
          limit: 100,
          fresh: true,
        });
        if (items.length === 0)
          throw new Error("list_all returned no insight for a project with a blocked chain");
        let last = Number.POSITIVE_INFINITY;
        for (const item of items) {
          const roles = Array.isArray(item.roles) ? item.roles : [];
          if (roles.length === 0)
            throw new Error(`insight ${String(item.id)} is addressed to no role`);
          if (typeof item.score !== "number" || item.score > last) {
            throw new Error(
              `list_all is not strongest first at ${String(item.id)} (score ${String(item.score)} after ${last})`
            );
          }
          last = item.score;
        }
        if (!items.some((i) => i.type === "blocked_chain")) {
          throw new Error(
            `the seeded blocked chain raises no blocked_chain insight; types: ${[...new Set(items.map((i) => String(i.type)))].join(", ")}`
          );
        }
      }
    );

    checks.finish();
  },
});
