import {
  composeStatusBody,
  type HealthVerdict,
  type SprintHealth,
  type StatusDelta,
  type StatusUpdateDraftBrief,
  suggestProjectStatus,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { ValidationError } from "../../domain/errors";
import type { SnapshotItem, SnapshotMilestone } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { isComplete, issueRef, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { judgeMilestone } from "./milestone-health";
import { envelope, LIST_CAP, refOfItem, requireIteration, VERDICT_RANK } from "./shared";
import { measureSprint } from "./sprint-health";
import type { BriefDeps, PostedStatusUpdate } from "./types";

const SHIPPED_WINDOW_DAYS = 7;

/** Milestone numbers named in a housekeeping note before "+K more". */
const HOUSEKEEPING_CAP = 10;

/** Open, past due and holding no issues at all: nothing to forecast, only to close. */
function isEmptyPastDue(m: SnapshotMilestone, now: Date): boolean {
  return (
    m.openIssues === 0 &&
    m.closedIssues === 0 &&
    m.dueOn !== undefined &&
    Date.parse(m.dueOn) < now.getTime()
  );
}

function emptyMilestoneNote(empty: readonly SnapshotMilestone[]): {
  count: number;
  numbers: number[];
  note: string;
} {
  const numbers = empty.slice(0, HOUSEKEEPING_CAP).map((m) => m.number);
  const more = empty.length - numbers.length;
  return {
    count: empty.length,
    numbers,
    note: `${countOf(empty.length, "empty past-due milestone")} (${numbers.map((n) => `#${n}`).join(", ")}${more > 0 ? `, +${more} more` : ""}) hold no issues and were left out of the status; close them.`,
  };
}

/** The bullet lines of the `## Risks` section of a posted status body. */
export function postedRisks(body: string): string[] {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^##\s+Risks\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const bullet = /^\s*[-*]\s+(.*\S)\s*$/.exec(line);
    if (bullet) out.push(bullet[1]);
  }
  return out;
}

/** A risk of this draft with the stable phrase its line carries, to match it against a posted body. */
interface RiskEntry {
  key?: string;
  /** The key is a phrase inside the line, not its leading subject (the open-blocker sentence). */
  infix?: boolean;
  line: string;
}

/**
 * Whether a posted risk line is about `risk`. A subject matches only whole: `milestone v1` is not
 * `milestone v1.1`, and `#1 CI` is not `#12 CI`.
 */
function postedAbout(posted: string, risk: { key: string; infix?: boolean }): boolean {
  if (risk.infix) return posted.includes(risk.key);
  return (
    posted === risk.key || posted.startsWith(`${risk.key}:`) || posted.startsWith(`${risk.key} `)
  );
}

/**
 * What changed since `last` was posted. Risks are matched by subject (a milestone or sprint
 * name, `#N CI`, the blocker sentence), not by their wording, which carries changing numbers.
 */
function statusDelta(input: {
  last: PostedStatusUpdate;
  suggested: string;
  risks: readonly RiskEntry[];
  items: readonly SnapshotItem[];
  milestones: readonly { milestone: { title: string; dueOn?: string }; daysOverdue?: number }[];
}): { delta: StatusDelta; shippedAll: SnapshotItem[] } {
  const { last } = input;
  const postedMs = Date.parse(last.createdAt);
  const shippedAll = input.items
    .filter((i) => i.closedAt !== undefined && Date.parse(i.closedAt) >= postedMs)
    .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  const prior = postedRisks(last.body);
  const current = input.risks.filter((r): r is RiskEntry & { key: string } => r.key !== undefined);
  const newRisks = current.filter((r) => !prior.some((p) => postedAbout(p, r))).map((r) => r.line);
  const resolvedRisks = prior.filter((p) => !current.some((r) => postedAbout(p, r)));
  const slipped = input.milestones.flatMap((m) =>
    m.daysOverdue !== undefined &&
    m.milestone.dueOn !== undefined &&
    Date.parse(m.milestone.dueOn) > postedMs
      ? [{ title: m.milestone.title, dueOn: m.milestone.dueOn, daysOverdue: m.daysOverdue }]
      : []
  );
  return {
    shippedAll,
    delta: {
      since: { postedAt: last.createdAt, status: last.status },
      ...(last.status !== null && last.status !== input.suggested
        ? { statusChange: { from: last.status, to: input.suggested } }
        : {}),
      shipped: shippedAll.slice(0, LIST_CAP).map(refOfItem),
      shippedTotal: shippedAll.length,
      newRisks: newRisks.slice(0, LIST_CAP),
      resolvedRisks: resolvedRisks.slice(0, LIST_CAP),
      slipped: slipped.slice(0, LIST_CAP),
    },
  };
}

/** The `Changed since the last update` section of the body, one line per change. */
function changeLines(delta: StatusDelta): string[] {
  const lines = [
    ...(delta.statusChange
      ? [`Status moved from ${delta.statusChange.from} to ${delta.statusChange.to}.`]
      : []),
    ...delta.slipped.map(
      (m) =>
        `Slipped: milestone ${m.title} was due ${m.dueOn.slice(0, 10)} and is ${countOf(m.daysOverdue, "day")} overdue.`
    ),
    ...delta.newRisks.map((r) => `New risk: ${r}`),
    ...delta.resolvedRisks.map((r) => `No longer a risk: ${r}`),
  ];
  return lines.length > 0
    ? lines
    : ["No change in status, risks or milestone dates since the last update."];
}

/**
 * PREVIEW of the project status update: suggested status from milestone and sprint
 * verdicts, plus a markdown body. Never posts; `nextActions[0]` is the exact
 * `manage_status_updates create` call to review and send.
 */
export async function statusUpdateDraft(
  deps: BriefDeps,
  projectId: string
): Promise<StatusUpdateDraftBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const components: StatusUpdateDraftBrief["components"] = [];
  const openMilestones = snapshot.milestones.filter((m) => m.state === "open");
  // An empty past-due milestone carries no work: it is housekeeping, not schedule risk.
  const emptyPastDue = openMilestones
    .filter((m) => isEmptyPastDue(m, now))
    .sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? "") || a.number - b.number);
  const stale = new Set(emptyPastDue.map((m) => m.number));
  const milestones = openMilestones
    .filter((m) => !stale.has(m.number))
    .map((m) => judgeMilestone(deps, snapshot, m, now));
  for (const h of milestones) {
    components.push({
      subject: `milestone ${h.milestone.title}`,
      verdict: h.verdict,
      rationale: h.rationale,
    });
  }
  let sprint: SprintHealth | undefined;
  try {
    const iteration = requireIteration(snapshot, now);
    sprint = measureSprint(snapshot, iteration, now).health;
    components.push({
      subject: `sprint ${sprint.sprint.title}`,
      verdict: sprint.verdict,
      rationale: sprint.rationale,
    });
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
  }

  const status = suggestProjectStatus(components.map((c) => c.verdict as HealthVerdict));
  const windowStart = now.getTime() - SHIPPED_WINDOW_DAYS * MS_PER_DAY;
  const shipped = snapshot.items
    .filter((i) => i.closedAt !== undefined && Date.parse(i.closedAt) >= windowStart)
    .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  const inFlight = snapshot.items.filter(
    (i) =>
      i.state === "open" && (i.claimedBy !== undefined || /progress|doing/i.test(i.status ?? ""))
  );
  const redPrs = snapshot.pullRequests.filter(
    (p) => p.state === "open" && (p.ciState === "failure" || p.ciState === "error")
  );
  const blocked = snapshot.items.filter(
    (i) => i.state === "open" && i.blockedBy.some((b) => b.state === "open")
  );

  const flagged = components
    .filter((c) => c.verdict === "off_track" || c.verdict === "at_risk")
    .sort(
      (a, b) => VERDICT_RANK[a.verdict as HealthVerdict] - VERDICT_RANK[b.verdict as HealthVerdict]
    );
  const riskEntries: RiskEntry[] = [
    ...flagged
      .slice(0, LIST_CAP)
      .map((c) => ({ key: c.subject, line: `${c.subject}: ${c.rationale}` })),
    ...(flagged.length > LIST_CAP
      ? [
          {
            line: `…and ${flagged.length - LIST_CAP} more ${plural(flagged.length - LIST_CAP, "component")} off plan.`,
          },
        ]
      : []),
    ...redPrs.slice(0, LIST_CAP).map((p) => ({
      key: `${issueRef(p.number)} CI`,
      line: `${issueRef(p.number)} CI is ${p.ciState}: ${p.title}`,
    })),
    ...(blocked.length > 0
      ? [
          {
            key: "on an open blocker",
            infix: true,
            line: `${countOf(blocked.length, "open item")} ${plural(blocked.length, "waits", "wait")} on an open blocker (${blocked
              .slice(0, LIST_CAP)
              .map((i) => issueRef(i.number))
              .join(", ")}).`,
          },
        ]
      : []),
  ];
  const risks = riskEntries.map((r) => r.line);
  const offTrack = flagged.filter((c) => c.verdict === "off_track");
  const asks = [
    ...offTrack.slice(0, LIST_CAP).map((c) => `Decide scope or date for ${c.subject}.`),
    ...(offTrack.length > LIST_CAP ? [`…and ${offTrack.length - LIST_CAP} more.`] : []),
  ];

  const list = (items: SnapshotItem[], cap = LIST_CAP) => [
    ...items.slice(0, cap).map((i) => `${issueRef(i.number)} ${i.title}`),
    ...(items.length > cap ? [`…and ${items.length - cap} more`] : []),
  ];
  const caveats = snapshotCaveats(snapshot);
  let delta: StatusDelta | undefined;
  let sinceLast: SnapshotItem[] | undefined;
  if (deps.lastStatusUpdate !== undefined) {
    try {
      const last = await deps.lastStatusUpdate(projectId);
      if (last === undefined) {
        caveats.push(
          "No status update was posted before: this draft is the first, so nothing is compared."
        );
      } else {
        const result = statusDelta({
          last,
          suggested: status,
          risks: riskEntries,
          items: snapshot.items,
          milestones,
        });
        delta = result.delta;
        sinceLast = result.shippedAll;
      }
    } catch (error) {
      caveats.push(
        `The last status update could not be read, so no changes are shown: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  const body = composeStatusBody({
    ...(delta !== undefined ? { changes: changeLines(delta) } : {}),
    shipped: list(sinceLast ?? shipped),
    inFlight: list(inFlight),
    risks,
    asks,
  });
  const dueDates = milestones
    .map((h) => h.milestone.dueOn)
    .filter((d): d is string => d !== undefined && Date.parse(d) >= now.getTime())
    .sort();
  const targetDate = dueDates[0]?.slice(0, 10);
  const judged = [...components].sort(
    (a, b) => VERDICT_RANK[a.verdict as HealthVerdict] - VERDICT_RANK[b.verdict as HealthVerdict]
  );
  const rationale =
    components.length > 0
      ? [
          ...judged.slice(0, LIST_CAP).map((c) => `${c.subject}: ${c.verdict} — ${c.rationale}`),
          ...(judged.length > LIST_CAP ? [`…and ${judged.length - LIST_CAP} more.`] : []),
        ]
      : ["No open milestone or running sprint to judge; status defaults to INACTIVE."];

  const draft = {
    suggestedStatus: status,
    rationale,
    body,
    ...(targetDate !== undefined ? { targetDate } : {}),
  };
  const create: NextAction = {
    tool: "manage_status_updates",
    args: {
      action: "create",
      projectId: snapshot.meta.projectId,
      status,
      body,
      ...(targetDate !== undefined ? { targetDate } : {}),
    },
    effect: "write",
    reason: "Post this draft as the project status update after reviewing it; nothing was posted.",
  };
  if (!isComplete(snapshot)) {
    caveats.push("Draft is built from a partial snapshot; review the numbers before posting.");
  }
  const nextActions: NextAction[] = [create];
  const housekeeping = emptyPastDue.length > 0 ? emptyMilestoneNote(emptyPastDue) : undefined;
  if (housekeeping !== undefined) {
    nextActions.push({
      tool: "manage_milestones",
      args: { action: "update", milestoneId: String(emptyPastDue[0].number), state: "closed" },
      effect: "write",
      reason: `Housekeeping: close the oldest of the ${housekeeping.count} empty past-due milestones (#${emptyPastDue[0].number}), then repeat for ${
        housekeeping.numbers
          .slice(1)
          .map((n) => `#${n}`)
          .join(", ") || "the rest"
      }.`,
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions),
    draft,
    ...(delta !== undefined ? { delta } : {}),
    components,
    ...(housekeeping !== undefined ? { housekeeping } : {}),
  };
}
