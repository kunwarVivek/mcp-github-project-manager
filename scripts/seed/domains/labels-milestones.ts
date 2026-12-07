import { isRecord, SeedToolError } from "../runtime/client";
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

function labelNames(data: unknown): Set<string> {
  const items = isRecord(data) ? data.items : undefined;
  if (!Array.isArray(items)) {
    throw new Error(`manage_labels/list returned no items: ${JSON.stringify(data)?.slice(0, 300)}`);
  }
  const names = new Set<string>();
  for (const item of items) {
    if (isRecord(item) && typeof item.name === "string") names.add(item.name.toLowerCase());
  }
  return names;
}

function milestoneRef(data: unknown, title: string, dueOn: string): MilestoneRef {
  if (!isRecord(data) || typeof data.number !== "number") {
    throw new Error(
      `manage_milestones/create returned no milestone number: ${JSON.stringify(data)?.slice(0, 300)}`
    );
  }
  return {
    number: data.number,
    nodeId: typeof data.id === "string" ? data.id : undefined,
    title,
    dueOn,
  };
}

export const domain = defineDomain({
  name: "labels-milestones",
  dependsOn: ["preflight"],
  tiers: ["smoke", "full"],
  // Labels and milestones are REST-only: the only GraphQL cost is none.
  estimatePoints: { smoke: 2, full: 2 },
  async run(ctx) {
    // Labels. Missing labels are silently dropped when issues are created, so
    // every label the scenario applies must exist first. There is no delete
    // action: labels are permanent, hence list-before-create.
    const tag = runLabel(ctx.runId);
    const wanted: LabelSpec[] = [
      { name: tag, color: "ededed", description: `Seed run ${ctx.runId}` },
      ...SCENARIO_LABELS,
    ];
    const { data: existing } = await ctx.client.call("manage_labels", {
      action: "list",
      limit: 100,
    });
    const present = labelNames(existing);

    for (const label of wanted) {
      if (present.has(label.name.toLowerCase())) continue;
      try {
        await ctx.client.call("manage_labels", {
          action: "create",
          name: label.name,
          color: label.color,
          description: label.description,
        });
      } catch (error) {
        // 422 already_exists beyond the first 100 listed labels is success.
        if (!(error instanceof SeedToolError) || !/already.?exist|422/i.test(error.message)) {
          throw error;
        }
      }
      ctx.manifest.record({ domain: "labels-milestones", kind: "label", id: label.name });
    }

    // Verify through the product, not from our own bookkeeping.
    const { data: after } = await ctx.client.call("manage_labels", { action: "list", limit: 100 });
    const have = labelNames(after);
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
      const { data } = await ctx.client.call("manage_milestones", {
        action: "create",
        title: spec.title,
        description: spec.description,
        dueDate: dueOn,
        idempotencyKey: stepKey(ctx, spec.step),
      });
      const ref = milestoneRef(data, spec.title, dueOn);
      ctx.manifest.record({
        domain: "labels-milestones",
        kind: "milestone",
        id: String(ref.number),
        number: ref.number,
        nodeId: ref.nodeId,
        url: isRecord(data) && typeof data.url === "string" ? data.url : undefined,
        cleanup: {
          tool: "manage_milestones",
          args: { action: "delete", milestoneId: String(ref.number) },
        },
      });
      put(ctx.shared, spec.key === "mvp" ? "milestones.mvp" : "milestones.ga", ref);
      created.push(ref);
    }

    const { data: listed } = await ctx.client.call("manage_milestones", {
      action: "list",
      status: "open",
    });
    const listedNumbers = new Set<number>();
    if (Array.isArray(listed)) {
      for (const m of listed)
        if (isRecord(m) && typeof m.number === "number") listedNumbers.add(m.number);
    }
    for (const ref of created) {
      if (!listedNumbers.has(ref.number)) {
        throw new Error(
          `milestone #${ref.number} "${ref.title}" is not in manage_milestones/list (open)`
        );
      }
    }
    ctx.log(
      `${wanted.length} labels ensured; milestones #${created.map((m) => m.number).join(", #")}`
    );
  },
});
