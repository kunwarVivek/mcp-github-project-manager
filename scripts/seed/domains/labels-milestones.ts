import { act, addToProject, dataOf, int, listAll, report, send, str } from "../journeys/support";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { runLabel } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { stepKey, tagged } from "../runtime/util";
import { type MilestoneRef, put } from "../state";

interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

const SCENARIO_LABELS: readonly LabelSpec[] = [
  { name: "prd", color: "5319e7", description: "Product requirements document" },
  { name: "epic", color: "3e4b9e", description: "Epic: groups stories" },
  { name: "story", color: "1d76db", description: "User story" },
  { name: "task", color: "0e8a16", description: "Implementable engineering task" },
  { name: "priority:high", color: "b60205", description: "Priority: high" },
  { name: "priority:medium", color: "fbca04", description: "Priority: medium" },
  { name: "priority:low", color: "c2e0c6", description: "Priority: low" },
  { name: "type:feature", color: "a2eeef", description: "Type: feature" },
  { name: "type:bug", color: "d73a4a", description: "Type: bug" },
  { name: "area:api", color: "0052cc", description: "Area: refunds API" },
  { name: "area:ledger", color: "006b75", description: "Area: ledger" },
  { name: "area:notify", color: "d4c5f9", description: "Area: notifications" },
  { name: "blocked-demo", color: "e99695", description: "Part of the blocked-chain demo" },
  { name: "phase:1", color: "bfdadc", description: "Delivery phase 1 (MVP)" },
  { name: "phase:2", color: "c5def5", description: "Delivery phase 2 (GA)" },
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** The overdue fixture's due date lies this far in the past (GitHub accepts past due dates). */
const OVERDUE_DAYS_AGO = 3;
/** The tight fixture is due this soon; its open scope cannot finish at the pace its board shows. */
const TIGHT_DUE_IN_DAYS = 5;
const OVERDUE_OPEN_ISSUES = 2;
const TIGHT_OPEN_ISSUES = 5;
const TIGHT_CLOSED_ISSUES = 1;

interface FixtureIssue {
  number: number;
  nodeId: string;
  title: string;
}

/** An issue of the run (tagged, run-labelled) assigned to `milestone`. */
async function fixtureIssue(
  ctx: SeedContext,
  step: string,
  title: string,
  milestone: MilestoneRef
): Promise<FixtureIssue> {
  if (!milestone.nodeId) throw new Error(`milestone #${milestone.number} has no node id`);
  const created = dataOf(
    await act(ctx, "manage_issues", {
      action: "create",
      title: tagged(ctx, title),
      description: `Slip fixture for milestone "${milestone.title}" (seed ${ctx.runId}).`,
      labels: [runLabel(ctx.runId), "task"],
      milestoneId: milestone.nodeId,
      idempotencyKey: stepKey(ctx, step),
    }),
    `manage_issues/create ${step}`
  );
  const issue = {
    number: int(created.number, `${step} number`),
    nodeId: str(created.id, `${step} node id`),
    title: str(created.title, `${step} title`),
  };
  ctx.manifest.record({
    domain: "labels-milestones",
    kind: "issue",
    id: issue.nodeId,
    number: issue.number,
    nodeId: issue.nodeId,
    cleanup: {
      tool: "manage_issues",
      args: { action: "update", issueId: String(issue.number), status: "closed" },
    },
  });
  return issue;
}

async function createMilestone(
  ctx: SeedContext,
  step: string,
  title: string,
  description: string,
  dueMs: number
): Promise<MilestoneRef> {
  const dueOn = new Date(Date.now() + dueMs).toISOString();
  const data = dataOf(
    await act(ctx, "manage_milestones", {
      action: "create",
      title,
      description,
      dueDate: dueOn,
      idempotencyKey: stepKey(ctx, step),
    }),
    "manage_milestones/create"
  );
  const ref = milestoneRef(data, title, dueOn);
  ctx.manifest.record({
    domain: "labels-milestones",
    kind: "milestone",
    id: String(ref.number),
    number: ref.number,
    nodeId: ref.nodeId,
    url: typeof data.url === "string" ? data.url : undefined,
    cleanup: {
      tool: "manage_milestones",
      args: { action: "delete", milestoneId: String(ref.number) },
    },
  });
  return ref;
}

/**
 * Two schedules that are already slipping, so the manager-side journeys judge a known truth:
 * - overdue: due three days ago with two open issues (verdict off_track, escalate, never ON_TRACK);
 * - tight: due in five days, one issue closed and five still open, all on the board. At the
 *   pace the board shows (1 closed in the throughput window) the open scope needs weeks:
 *   off_track with a projected finish far past the due date.
 */
async function slipFixtures(ctx: SeedContext): Promise<void> {
  const overdue = await createMilestone(
    ctx,
    "m-overdue",
    tagged(ctx, "Refund Pilot (overdue)"),
    "Pilot cut-over that was due three days ago and still has open work.",
    -OVERDUE_DAYS_AGO * DAY_MS
  );
  const overdueFixtures: FixtureIssue[] = [];
  for (let i = 1; i <= OVERDUE_OPEN_ISSUES; i++) {
    overdueFixtures.push(
      await fixtureIssue(ctx, `overdue-${i}`, `Pilot cut-over task ${i}`, overdue)
    );
  }
  // On the board: the project summary lists overdue milestones from the board's items.
  await addToProject(ctx, "labels-milestones", overdueFixtures);
  put(ctx.shared, "slip.overdue", {
    milestone: overdue,
    issues: overdueFixtures.map((i) => i.number),
  });

  const tight = await createMilestone(
    ctx,
    "m-tight",
    tagged(ctx, "Refund Audit Export (due in 5 days)"),
    "Audit export due in five days, with far more open scope than the team closes.",
    TIGHT_DUE_IN_DAYS * DAY_MS
  );
  const issues: FixtureIssue[] = [];
  for (let i = 1; i <= TIGHT_OPEN_ISSUES + TIGHT_CLOSED_ISSUES; i++) {
    issues.push(await fixtureIssue(ctx, `tight-${i}`, `Audit export task ${i}`, tight));
  }
  // On the board: the milestone's throughput is measured from its board items.
  await addToProject(ctx, "labels-milestones", issues);
  const closedOnes = issues.slice(0, TIGHT_CLOSED_ISSUES);
  for (const issue of closedOnes) {
    await act(ctx, "manage_issues", {
      action: "update",
      issueId: String(issue.number),
      status: "closed",
    });
  }
  put(ctx.shared, "slip.tight", {
    milestone: tight,
    open: issues.slice(TIGHT_CLOSED_ISSUES).map((i) => i.number),
    closed: closedOnes.map((i) => i.number),
  });

  // The product, not our bookkeeping, must agree the fixtures are what they claim to be.
  for (const [ref, open, closed] of [
    [overdue, OVERDUE_OPEN_ISSUES, 0],
    [tight, TIGHT_OPEN_ISSUES, TIGHT_CLOSED_ISSUES],
  ] as const) {
    const m = await report(ctx, "manage_milestones", {
      action: "get_metrics",
      milestoneId: String(ref.number),
    });
    if (m.openIssues !== open || m.closedIssues !== closed) {
      throw new Error(
        `slip fixture "${ref.title}": expected ${open} open / ${closed} closed, observed ${String(m.openIssues)} / ${String(m.closedIssues)}`
      );
    }
    const expectedPct = Math.round((closed / (open + closed)) * 100);
    if (
      m.totalIssues !== open + closed ||
      Math.round(Number(m.completionPercentage)) !== expectedPct
    ) {
      throw new Error(
        `slip fixture "${ref.title}": expected ${open + closed} total at ${expectedPct}% complete, observed ${String(m.totalIssues)} at ${String(m.completionPercentage)}%`
      );
    }
    // Only the overdue fixture is overdue; the tight one is not yet past due.
    if (m.isOverdue !== (ref === overdue)) {
      throw new Error(
        `slip fixture "${ref.title}": isOverdue should be ${String(ref === overdue)}, got ${String(m.isOverdue)}`
      );
    }
    if (ref === overdue && !(Number(m.daysOverdue) >= OVERDUE_DAYS_AGO - 1)) {
      throw new Error(
        `overdue fixture "${ref.title}": daysOverdue should be about ${OVERDUE_DAYS_AGO}, got ${String(m.daysOverdue)}`
      );
    }
  }
}

/** Lower-cased names of every label of the repository, all pages. */
async function labelNames(ctx: SeedContext): Promise<Set<string>> {
  const { items } = await listAll(ctx, "manage_labels", { action: "list", limit: 100 });
  return new Set(items.map((item) => str(item.name, "label name").toLowerCase()));
}

function milestoneRef(data: Json, title: string, dueOn: string): MilestoneRef {
  return {
    number: int(data.number, "manage_milestones/create number"),
    nodeId: typeof data.id === "string" ? data.id : undefined,
    title,
    dueOn,
  };
}

export const domain = defineDomain({
  name: "labels-milestones",
  // The slip fixtures put issues on the seed board, so the project must exist first.
  dependsOn: ["preflight", "project"],
  tiers: ["smoke", "full"],
  // Labels and milestones are REST-only; the slip fixtures add 8 board items (add_item + listing polls).
  estimatePoints: { smoke: 60, full: 60 },
  async run(ctx) {
    // Labels. Missing labels are silently dropped when issues are created, so
    // every label the scenario applies must exist first. There is no delete
    // action: labels are permanent, hence list-before-create.
    const tag = runLabel(ctx.runId);
    const wanted: LabelSpec[] = [
      { name: tag, color: "ededed", description: `Seed run ${ctx.runId}` },
      ...SCENARIO_LABELS,
    ];
    const present = await labelNames(ctx);

    for (const label of wanted) {
      if (present.has(label.name.toLowerCase())) continue;
      const created = await send(ctx, "manage_labels", {
        action: "create",
        name: label.name,
        color: label.color,
        description: label.description,
      });
      // A label that already exists is success (the list above can lag a concurrent run).
      if (created.isError && !/already.?exist|422|validation/i.test(created.message)) {
        throw new Error(
          `manage_labels/create ${label.name} failed [${created.code}]: ${created.message}`
        );
      }
      ctx.manifest.record({ domain: "labels-milestones", kind: "label", id: label.name });
    }

    // Verify through the product, not from our own bookkeeping.
    const have = await labelNames(ctx);
    const missing = wanted.filter((l) => !have.has(l.name.toLowerCase())).map((l) => l.name);
    if (missing.length > 0) {
      throw new Error(
        `labels missing after create: expected all of ${wanted.length}, absent: ${missing.join(", ")}`
      );
    }
    put(ctx.shared, "labels.runTag", tag);
    put(
      ctx.shared,
      "labels.all",
      wanted.map((l) => l.name)
    );

    // Milestones: MVP due in two weeks, GA in four.
    const specs = [
      {
        key: "mvp" as const,
        step: "m1",
        title: tagged(ctx, "Instant Refunds MVP (API)"),
        description: "Refund request API with idempotent processing, shipped first.",
        dueMs: 14 * DAY_MS,
      },
      {
        key: "ga" as const,
        step: "m2",
        title: tagged(ctx, "Instant Refunds GA (ledger + notifications)"),
        description: "Ledger postings and customer notifications; general availability.",
        dueMs: 28 * DAY_MS,
      },
    ];
    const created: MilestoneRef[] = [];
    for (const spec of specs) {
      const dueOn = new Date(Date.now() + spec.dueMs).toISOString();
      const data = dataOf(
        await act(ctx, "manage_milestones", {
          action: "create",
          title: spec.title,
          description: spec.description,
          dueDate: dueOn,
          idempotencyKey: stepKey(ctx, spec.step),
        }),
        "manage_milestones/create"
      );
      const ref = milestoneRef(data, spec.title, dueOn);
      ctx.manifest.record({
        domain: "labels-milestones",
        kind: "milestone",
        id: String(ref.number),
        number: ref.number,
        nodeId: ref.nodeId,
        url: typeof data.url === "string" ? data.url : undefined,
        cleanup: {
          tool: "manage_milestones",
          args: { action: "delete", milestoneId: String(ref.number) },
        },
      });
      put(ctx.shared, spec.key === "mvp" ? "milestones.mvp" : "milestones.ga", ref);
      created.push(ref);
    }

    const { items: listed } = await listAll(ctx, "manage_milestones", {
      action: "list",
      status: "open",
      limit: 100,
    });
    const listedNumbers = new Set<number>(
      listed.flatMap((m) => (typeof m.number === "number" ? [m.number] : []))
    );
    for (const ref of created) {
      if (!listedNumbers.has(ref.number)) {
        throw new Error(
          `milestone #${ref.number} "${ref.title}" is not in manage_milestones/list (open)`
        );
      }
    }
    await slipFixtures(ctx);
    ctx.log(
      `${wanted.length} labels ensured; milestones #${created.map((m) => m.number).join(", #")} + slip fixtures`
    );
  },
});
