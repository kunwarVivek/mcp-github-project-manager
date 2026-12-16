import type {
  PolicyActualRow,
  PolicyOffender,
  PolicyRowKey,
  PolicyUnit,
  PolicyVsActualBrief,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { classifySnapshotAgent } from "../../domain/insights/fleet-health";
import { reviewWaitingSince, type SnapshotItem } from "../../domain/insights/snapshot";
import type { InsightThresholdKey } from "../../domain/insights/thresholds";
import { DEFAULT_STALE_POLICY } from "../../domain/policy";
import { countOf, plural } from "../../domain/text";
import { isInReview, MS_PER_DAY, MS_PER_MINUTE, snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP, refOfItem, refOfPr } from "./shared";
import type { BriefDeps } from "./types";

const OFFENDER_CAP = 3;
const MS_PER_HOUR = 3_600_000;

const round1 = (n: number) => Math.round(n * 10) / 10;

interface Measure {
  /** Larger is worse. */
  value: number;
  offender: PolicyOffender;
}

/** One row from every measured value: breached when any exceeds the limit (`>=` when `inclusive`). */
function rowOf(input: {
  key: PolicyRowKey;
  label: string;
  unit: PolicyUnit;
  limit: number;
  overridden: boolean;
  measures: readonly Measure[];
  inclusive?: boolean;
  /** Override which measures count as breaches (the agent-health rule is not a plain comparison). */
  isBreach?: (m: Measure) => boolean;
}): PolicyActualRow {
  const over =
    input.isBreach ??
    ((m: Measure) => (input.inclusive ? m.value >= input.limit : m.value > input.limit));
  const sorted = [...input.measures].sort((a, b) => b.value - a.value);
  const breaching = sorted.filter(over);
  return {
    key: input.key,
    label: input.label,
    unit: input.unit,
    limit: input.limit,
    ...(sorted.length === 0 ? {} : { actual: round1(sorted[0].value) }),
    breaches: breaching.length,
    status: sorted.length === 0 ? "idle" : breaching.length > 0 ? "breached" : "within",
    overridden: input.overridden,
    offenders: breaching.slice(0, OFFENDER_CAP).map((m) => m.offender),
  };
}

/**
 * The team's limits set against what is measured right now: WIP per owner, agent silence, review
 * SLA, stalled work, claims without a PR, rejection loops and stale PRs. Limits are the effective
 * values (defaults plus the team's overrides; `overridden` marks the changed ones); a row with
 * nothing to measure is `idle`, never "within". Read-only.
 */
export async function policyVsActualBrief(
  deps: BriefDeps,
  projectId: string
): Promise<PolicyVsActualBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const nowMs = now.getTime();
  const { effective: t, overridden } = await deps.thresholds();
  const stale = await deps.stalePolicy();
  const reviewSlaHours = await deps.reviewSlaHours();
  const over = (key: InsightThresholdKey) => overridden.includes(key);
  const caveats = snapshotCaveats(snapshot);
  const open = snapshot.items.filter((i) => i.state === "open");
  const refMeasure = (item: SnapshotItem, value: number): Measure => ({
    value,
    offender: { subject: `#${item.number}`, value: round1(value), ref: refOfItem(item) },
  });

  // WIP per owner: in-progress items by claim holder, else assignees (the detector's rule).
  const byOwner = new Map<string, number>();
  for (const item of open) {
    if (!/progress|doing|started|active/i.test(item.status ?? "")) continue;
    for (const owner of item.claimedBy ? [item.claimedBy] : item.assignees) {
      byOwner.set(owner, (byOwner.get(owner) ?? 0) + 1);
    }
  }
  const wip = rowOf({
    key: "wip_limit",
    label: "Work in progress per owner",
    unit: "items",
    limit: t.wipLimit,
    overridden: over("wipLimit"),
    measures: [...byOwner].map(([owner, n]) => ({
      value: n,
      offender: { subject: owner, value: n },
    })),
  });

  // Agent silence: only agents holding a claim can be stale; the verdict is the shared health rule.
  const health = snapshot.agents
    .map((agent) => ({ agent, h: classifySnapshotAgent(agent, snapshot, stale, now) }))
    .filter(({ h }) => h.holdsClaim && h.silentMinutes !== undefined);
  const silence = rowOf({
    key: "stale_agent",
    label: "Agent silence while holding a claim",
    unit: "minutes",
    limit: stale.defaultMinutes,
    overridden:
      stale.defaultMinutes !== DEFAULT_STALE_POLICY.defaultMinutes ||
      Object.keys(stale.perRole).length > 0,
    measures: health.map(({ agent, h }) => ({
      value: h.silentMinutes as number,
      offender: { subject: agent.id, value: h.silentMinutes as number },
    })),
    // A role may have its own limit: breached is the health verdict, not a comparison with the default.
    isBreach: (m) =>
      health.some(({ agent, h }) => agent.id === m.offender.subject && h.state === "stale"),
  });

  const waiting = open
    .filter(isInReview)
    .map((i) => refMeasure(i, (nowMs - Date.parse(reviewWaitingSince(i))) / MS_PER_HOUR));
  const review = rowOf({
    key: "review_sla",
    label: "Wait for a review verdict",
    unit: "hours",
    limit: reviewSlaHours,
    overridden: over("reviewQueueHours"),
    measures: waiting,
  });

  const stalled = rowOf({
    key: "stalled_item",
    label: "In-progress work nobody touched",
    unit: "days",
    limit: t.stalledItemDays,
    overridden: over("stalledItemDays"),
    measures: open
      .filter(
        (i) =>
          /progress|doing|started|active/i.test(i.status ?? "") &&
          i.claimedBy === undefined &&
          !i.blockedBy.some((b) => b.state === "open")
      )
      .map((i) => refMeasure(i, (nowMs - Date.parse(i.updatedAt)) / MS_PER_DAY)),
  });

  const hasPr = (n: number) =>
    snapshot.pullRequests.some((p) => p.state !== "closed" && p.linkedIssueNumbers.includes(n));
  const claims = rowOf({
    key: "claim_without_progress",
    label: "Claim held with no PR",
    unit: "minutes",
    limit: t.claimWithoutProgressMinutes,
    overridden: over("claimWithoutProgressMinutes"),
    measures: open
      .filter(
        (i) =>
          i.claimedBy !== undefined &&
          i.claimedAt !== undefined &&
          !isInReview(i) &&
          !hasPr(i.number)
      )
      .map((i) => refMeasure(i, (nowMs - Date.parse(i.claimedAt as string)) / MS_PER_MINUTE)),
  });

  const loops = rowOf({
    key: "rejection_loop",
    label: "Rejections on one item",
    unit: "rejections",
    limit: t.rejectionLoopCount,
    overridden: over("rejectionLoopCount"),
    inclusive: true,
    measures: open.filter((i) => i.rejectionCount > 0).map((i) => refMeasure(i, i.rejectionCount)),
  });

  const prs = rowOf({
    key: "pr_stale",
    label: "Open PR idle",
    unit: "days",
    limit: t.prStaleDays,
    overridden: over("prStaleDays"),
    measures: snapshot.pullRequests
      .filter((p) => p.state === "open" && !p.isDraft)
      .map((p) => ({
        value: (nowMs - Date.parse(p.updatedAt)) / MS_PER_DAY,
        offender: {
          subject: `#${p.number}`,
          value: round1((nowMs - Date.parse(p.updatedAt)) / MS_PER_DAY),
          ref: refOfPr(p),
        },
      })),
  });

  const rows = [wip, silence, review, stalled, claims, loops, prs].sort(
    (a, b) => rank(a) - rank(b)
  );
  const breached = rows.filter((r) => r.status === "breached").length;
  if (snapshot.meta.truncation.items || snapshot.meta.truncation.pullRequests) {
    caveats.push("Figures come from a capped snapshot: actuals are lower bounds.");
  }
  caveats.push(
    "Rejection counts on items beyond the snapshot's comment window are lower bounds. Limits are the team's effective thresholds; a changed limit is marked."
  );

  const nextActions: NextAction[] = [];
  if (breached > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "attention", projectId },
      effect: "read",
      reason: `${countOf(breached, "limit")} ${plural(breached, "is", "are")} breached: see which agents and reviews hold the work.`,
    });
    nextActions.push({
      tool: "insights",
      args: { action: "list", projectId, role: "em" },
      effect: "read",
      reason: "See the ranked causes behind the breached limits, with a call for each.",
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions.slice(0, LIST_CAP)),
    rows,
    breached,
  };
}

/** Breached first, then within, then idle; the table order otherwise. */
function rank(row: PolicyActualRow): number {
  return row.status === "breached" ? 0 : row.status === "within" ? 1 : 2;
}
