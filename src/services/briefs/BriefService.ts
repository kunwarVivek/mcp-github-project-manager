import {
  assessMilestoneHealth,
  assessSprintHealth,
  type BriefEnvelope,
  type BudgetOwnerInput,
  buildReleaseReadiness,
  composeStatusBody,
  type FleetBudgetBrief,
  type HealthVerdict,
  type MilestoneHealth,
  type MilestoneHealthBrief,
  type PlanExclusion,
  previewSprintPlan,
  projectExhaustionAt,
  type ReleaseBlocker,
  type ReleaseReadinessBrief,
  type SprintHealth,
  type SprintHealthBrief,
  type SprintPlanPreviewBrief,
  type StatusUpdateDraftBrief,
  type SwarmAttention,
  type SwarmAttentionBrief,
  suggestProjectStatus,
  summarizeFleetBudget,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ListView } from "../../domain/contract/list-result";
import { ValidationError } from "../../domain/errors";
import {
  type ProjectSnapshot,
  reviewWaitingSince,
  type SnapshotAgent,
  type SnapshotItem,
  type SnapshotIteration,
  type SnapshotMilestone,
} from "../../domain/insights/snapshot";
import { DEFAULT_STALE_POLICY, type StalePolicy } from "../../domain/policy";
import { ResourceNotFoundError, ResourceType } from "../../domain/resource-types";
import { countOf, plural } from "../../domain/text";
import {
  dayStart,
  isComplete,
  isInReview,
  issueRef,
  MS_PER_DAY,
  minutesBetween,
  notReadyReason,
  priorityRank,
  readyWork,
  sizeOf,
  snapshotCaveats,
} from "./helpers";
import { buildSwarmAttention } from "./swarm-attention";
import type { BriefServiceOptions, SnapshotSource } from "./types";

export const DEFAULT_THROUGHPUT_WINDOW_DAYS = 14;
const DEFAULT_WARNING_FRACTION = 0.8;
const SHIPPED_WINDOW_DAYS = 7;
const LIST_CAP = 5;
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

const VERDICT_RANK: Record<HealthVerdict, number> = {
  off_track: 0,
  at_risk: 1,
  unknown: 2,
  on_track: 3,
  done: 4,
};

/**
 * Role briefs: read-only judgements built from one bounded project snapshot.
 * Every brief states when it was made and whether the snapshot was complete, and
 * recommends the exact next call. Nothing here writes: `nextActions` are advice.
 */
export class BriefService {
  private readonly snapshots: SnapshotSource;
  private readonly stalePolicy: () => Promise<StalePolicy> | StalePolicy;
  private readonly clock: () => Date;
  private readonly windowDays: number;

  private readonly sprintGoal: BriefServiceOptions["sprintGoal"];

  constructor(options: BriefServiceOptions) {
    this.snapshots = options.snapshots;
    this.stalePolicy = options.stalePolicy ?? (() => DEFAULT_STALE_POLICY);
    this.clock = options.now ?? (() => new Date());
    this.windowDays = options.throughputWindowDays ?? DEFAULT_THROUGHPUT_WINDOW_DAYS;
    this.sprintGoal = options.sprintGoal;
  }

  // ----------------------------------------------------------------- milestone

  /**
   * Forecast per milestone: remaining scope over the milestone's own closing rate
   * (last `throughputWindowDays`) against its due date. With no `milestone`, every
   * open milestone is judged, worst first. `milestone` is a number or a title.
   */
  async milestoneHealth(
    projectId: string,
    milestone?: number | string
  ): Promise<MilestoneHealthBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const targets =
      milestone === undefined
        ? snapshot.milestones.filter((m) => m.state === "open")
        : [this.requireMilestone(snapshot, milestone)];

    const judged = targets.map((m) => this.judgeMilestone(snapshot, m, now));
    judged.sort(
      (a, b) =>
        VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict] ||
        (a.milestone.dueOn ?? "9").localeCompare(b.milestone.dueOn ?? "9")
    );

    const caveats = snapshotCaveats(snapshot);
    if (snapshot.meta.truncation.items) {
      caveats.push(
        "Throughput is measured on a capped item list and is a lower bound; verdicts may be too pessimistic."
      );
    }
    if (milestone === undefined && judged.length === 0) {
      caveats.push("No open milestones to judge.");
    }
    return {
      ...this.envelope(
        snapshot,
        now,
        caveats,
        judged.flatMap((m) => m.nextActions)
      ),
      milestones: judged,
      windowDays: this.windowDays,
    };
  }

  private judgeMilestone(
    snapshot: ProjectSnapshot,
    m: SnapshotMilestone,
    now: Date
  ): MilestoneHealth & { nextActions: NextAction[] } {
    const windowStart = now.getTime() - this.windowDays * MS_PER_DAY;
    const own = snapshot.items.filter((i) => i.milestoneNumber === m.number);
    const closedInWindow = own.filter(
      (i) => i.closedAt !== undefined && Date.parse(i.closedAt) >= windowStart
    ).length;
    // No loaded items for the milestone = no evidence, not "zero throughput".
    const throughputPerDay = own.length === 0 ? undefined : closedInWindow / this.windowDays;
    const health = assessMilestoneHealth({
      milestone: {
        number: m.number,
        title: m.title,
        ...(m.dueOn !== undefined ? { dueOn: m.dueOn } : {}),
      },
      open: m.openIssues,
      closed: m.closedIssues,
      ...(throughputPerDay !== undefined ? { throughputPerDay } : {}),
      now,
    });
    if (throughputPerDay !== undefined && snapshot.meta.truncation.items) {
      health.throughputLowerBound = true;
    }
    const id = String(m.number);
    const nextActions: NextAction[] = [];
    if (health.verdict === "off_track" || health.verdict === "at_risk") {
      nextActions.push({
        tool: "manage_issues",
        args: { action: "list", milestone: id, status: "open", limit: 50 },
        effect: "read",
        reason: `${health.rationale} List the ${countOf(health.progress.open, "open item")} to decide what to cut, reassign or unblock.`,
      });
    } else if (health.verdict === "done") {
      nextActions.push({
        tool: "manage_milestones",
        args: { action: "update", milestoneId: id, state: "closed" },
        effect: "write",
        reason: `Every item in "${m.title}" is closed; close the milestone.`,
      });
    } else if (health.verdict === "unknown") {
      nextActions.push({
        tool: "manage_milestones",
        args: { action: "get_metrics", milestoneId: id },
        effect: "read",
        reason: `${health.rationale} Inspect the milestone metrics before committing to a date.`,
      });
    }
    return { ...health, nextActions };
  }

  private requireMilestone(snapshot: ProjectSnapshot, ref: number | string): SnapshotMilestone {
    const found = snapshot.milestones.find(
      (m) =>
        m.number === Number(ref) ||
        (typeof ref === "string" && m.title.toLowerCase() === ref.trim().toLowerCase())
    );
    if (found === undefined) {
      const hint = snapshot.meta.truncation.milestones ? " (milestone list was capped)" : "";
      throw new ResourceNotFoundError(ResourceType.MILESTONE, `${ref}${hint}`);
    }
    return found;
  }

  // -------------------------------------------------------------------- sprint

  /** Burndown verdict for `sprintId`, or the iteration running now. */
  async sprintHealth(projectId: string, sprintId?: string): Promise<SprintHealthBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const iteration = this.requireIteration(snapshot, now, sprintId);
    const { health, items, size } = this.measureSprint(snapshot, iteration, now);

    const caveats = snapshotCaveats(snapshot);
    caveats.push(
      "Scope removed mid-sprint cannot be derived from a point-in-time read, so it is not reported. `scopeAdded` counts items created after the sprint started; items moved in from elsewhere are not seen."
    );
    if (snapshot.meta.truncation.items) {
      caveats.push("Sprint scope is measured on a capped item list; the sprint may be larger.");
    }
    let goal: string | undefined;
    if (this.sprintGoal) {
      try {
        goal = await this.sprintGoal(iteration.id, projectId);
      } catch (error) {
        caveats.push(
          `The sprint goal could not be read: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    return {
      ...this.envelope(
        snapshot,
        now,
        caveats,
        this.sprintNextActions(snapshot, health, items, size)
      ),
      health,
      ...(goal ? { goal } : {}),
    };
  }

  private sprintNextActions(
    snapshot: ProjectSnapshot,
    health: SprintHealth,
    items: SnapshotItem[],
    size: (i: SnapshotItem) => number
  ): NextAction[] {
    const base = { projectId: snapshot.meta.projectId, sprintId: health.sprint.id };
    if (health.verdict === "on_track" || health.verdict === "done") return [];
    const actions: NextAction[] = [
      {
        tool: "manage_sprints",
        args: { action: "get_metrics", ...base },
        effect: "read",
        reason: health.rationale,
      },
    ];
    if (health.projectedSpill > 0) {
      // Least urgent open, unstarted work first: that is what to cut to land the sprint.
      const cuttable = items
        .filter((i) => i.state === "open" && i.claimedBy === undefined)
        .sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || b.number - a.number);
      const cut: SnapshotItem[] = [];
      let covered = 0;
      for (const item of cuttable) {
        if (covered >= health.projectedSpill) break;
        cut.push(item);
        covered += size(item);
      }
      if (cut.length > 0) {
        actions.push({
          tool: "manage_sprints",
          args: { action: "remove_issues", ...base, issueIds: cut.map((i) => String(i.number)) },
          effect: "write",
          reason: `~${health.projectedSpill} ${health.unit} will spill; moving ${cut
            .map((i) => issueRef(i.number))
            .join(", ")} out (lowest priority, unclaimed) covers it.`,
        });
      }
    }
    return actions;
  }

  private requireIteration(
    snapshot: ProjectSnapshot,
    now: Date,
    sprintId?: string
  ): SnapshotIteration {
    if (sprintId !== undefined) {
      const found = snapshot.iterations.find((i) => i.id === sprintId);
      if (found === undefined) throw new ResourceNotFoundError(ResourceType.SPRINT, sprintId);
      return found;
    }
    const current = snapshot.iterations.find((i) => {
      const start = dayStart(i.startDate);
      return start <= now.getTime() && now.getTime() < start + i.durationDays * MS_PER_DAY;
    });
    if (current === undefined) {
      throw new ValidationError("No sprint is running now; pass sprintId to judge a specific one.");
    }
    return current;
  }

  // ------------------------------------------------------------------- release

  /**
   * Is the milestone shippable? Blocks on open issues (GitHub's own open count
   * wins over a capped item list), open PRs linked to its issues with red CI or
   * without approval, and approved-but-unmerged PRs.
   */
  async releaseReadiness(
    projectId: string,
    milestone: number | string
  ): Promise<ReleaseReadinessBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const m = this.requireMilestone(snapshot, milestone);
    const inMilestone = snapshot.items.filter((i) => i.milestoneNumber === m.number);
    const openItems = inMilestone.filter((i) => i.state === "open");
    const blocking: ReleaseBlocker[] = [];

    for (const item of openItems) {
      blocking.push({
        kind: "open_issue",
        ref: issueRef(item.number),
        reason: `Open in "${m.title}": ${item.title}`,
        next: {
          tool: "manage_issues",
          args: { action: "get", issueId: String(item.number) },
          effect: "read",
          reason: "Read the issue to decide whether to finish, defer or descope it.",
        },
      });
    }
    if (m.openIssues > openItems.length) {
      const missing = m.openIssues - openItems.length;
      blocking.push({
        kind: "open_issue",
        ref: `milestone:${m.number}`,
        reason: `GitHub reports ${countOf(m.openIssues, "open issue")} in "${m.title}" but ${countOf(missing, "issue")} ${plural(missing, "is", "are")} not on this project board snapshot (not on the board, or the item list was capped).`,
        next: {
          tool: "manage_issues",
          args: { action: "list", milestone: String(m.number), status: "open", limit: 50 },
          effect: "read",
          reason: "List every open issue of the milestone, including those off the board.",
        },
      });
    }

    const numbers = new Set(inMilestone.map((i) => i.number));
    for (const pr of snapshot.pullRequests) {
      if (pr.state !== "open" || !pr.linkedIssueNumbers.some((n) => numbers.has(n))) continue;
      const ref = issueRef(pr.number);
      const red = pr.ciState === "failure" || pr.ciState === "error";
      const approved = pr.reviewDecision === "approved";
      if (red) {
        blocking.push({
          kind: "failing_ci",
          ref,
          reason: `CI is ${pr.ciState} on "${pr.title}".`,
          next: {
            tool: "manage_prs",
            args: { action: "get", pullNumber: pr.number },
            effect: "read",
            reason: "Inspect the PR to find the failing check.",
          },
        });
      }
      if (!approved) {
        blocking.push({
          kind: "unreviewed_pr",
          ref,
          reason:
            pr.reviewDecision === "changes_requested"
              ? `Changes requested on "${pr.title}".`
              : `"${pr.title}" has no approving review${pr.isDraft ? " and is a draft" : ""}.`,
          next: {
            tool: "manage_prs",
            args: { action: "list_reviews", pullNumber: pr.number },
            effect: "read",
            reason: "See which reviews exist and who must still review.",
          },
        });
      }
      if (approved && !red) {
        blocking.push({
          kind: "open_pr",
          ref,
          reason: `"${pr.title}" is approved${pr.ciState === "pending" ? ", CI pending" : ""} but not merged.`,
          next: {
            tool: "manage_prs",
            args: { action: "get", pullNumber: pr.number },
            effect: "read",
            reason: "Confirm CI is green, then merge.",
          },
        });
      }
    }

    const complete = isComplete(snapshot) && snapshot.platform.registryError === undefined;
    const readiness = buildReleaseReadiness(blocking, now, m.title, complete);
    const caveats = snapshotCaveats(snapshot);
    if (readiness.verdict === "unknown") {
      caveats.push(
        "Nothing blocking was found, but the read was incomplete (a capped list or an unreadable source): readiness is unknown, not confirmed. Resolve the caveats above, or check the open issues and PRs directly."
      );
    } else if (readiness.verdict === "blocked" && !complete) {
      caveats.push("The blocker list is a lower bound: the read was incomplete.");
    }
    const nextActions: NextAction[] =
      blocking.length > 0
        ? blocking.flatMap((b) => (b.next ? [b.next] : [])).slice(0, LIST_CAP)
        : [
            {
              tool: "manage_releases",
              args: { action: "get_latest" },
              effect: "read",
              reason: `Nothing blocks "${m.title}"; check the latest release before cutting the next one.`,
            },
          ];
    return { ...this.envelope(snapshot, now, caveats, nextActions), readiness };
  }

  // -------------------------------------------------------------------- status

  /**
   * PREVIEW of the project status update: suggested status from milestone and sprint
   * verdicts, plus a markdown body. Never posts; `nextActions[0]` is the exact
   * `manage_status_updates create` call to review and send.
   */
  async statusUpdateDraft(projectId: string): Promise<StatusUpdateDraftBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const components: StatusUpdateDraftBrief["components"] = [];
    const openMilestones = snapshot.milestones.filter((m) => m.state === "open");
    // An empty past-due milestone carries no work: it is housekeeping, not schedule risk.
    const emptyPastDue = openMilestones
      .filter((m) => isEmptyPastDue(m, now))
      .sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? "") || a.number - b.number);
    const stale = new Set(emptyPastDue.map((m) => m.number));
    const milestones = openMilestones
      .filter((m) => !stale.has(m.number))
      .map((m) => this.judgeMilestone(snapshot, m, now));
    for (const h of milestones) {
      components.push({
        subject: `milestone ${h.milestone.title}`,
        verdict: h.verdict,
        rationale: h.rationale,
      });
    }
    let sprint: SprintHealth | undefined;
    try {
      const iteration = this.requireIteration(snapshot, now);
      sprint = this.measureSprint(snapshot, iteration, now).health;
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
        (a, b) =>
          VERDICT_RANK[a.verdict as HealthVerdict] - VERDICT_RANK[b.verdict as HealthVerdict]
      );
    const risks = [
      ...flagged.slice(0, LIST_CAP).map((c) => `${c.subject}: ${c.rationale}`),
      ...(flagged.length > LIST_CAP
        ? [
            `…and ${flagged.length - LIST_CAP} more ${plural(flagged.length - LIST_CAP, "component")} off plan.`,
          ]
        : []),
      ...redPrs
        .slice(0, LIST_CAP)
        .map((p) => `${issueRef(p.number)} CI is ${p.ciState}: ${p.title}`),
      ...(blocked.length > 0
        ? [
            `${countOf(blocked.length, "open item")} ${plural(blocked.length, "waits", "wait")} on an open blocker (${blocked
              .slice(0, LIST_CAP)
              .map((i) => issueRef(i.number))
              .join(", ")}).`,
          ]
        : []),
    ];
    const offTrack = flagged.filter((c) => c.verdict === "off_track");
    const asks = [
      ...offTrack.slice(0, LIST_CAP).map((c) => `Decide scope or date for ${c.subject}.`),
      ...(offTrack.length > LIST_CAP ? [`…and ${offTrack.length - LIST_CAP} more.`] : []),
    ];

    const list = (items: SnapshotItem[], cap = LIST_CAP) => [
      ...items.slice(0, cap).map((i) => `${issueRef(i.number)} ${i.title}`),
      ...(items.length > cap ? [`…and ${items.length - cap} more`] : []),
    ];
    const body = composeStatusBody({
      shipped: list(shipped),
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
      reason:
        "Post this draft as the project status update after reviewing it; nothing was posted.",
    };
    const caveats = snapshotCaveats(snapshot);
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
      ...this.envelope(snapshot, now, caveats, nextActions),
      draft,
      components,
      ...(housekeeping !== undefined ? { housekeeping } : {}),
    };
  }

  /** Sprint health plus the scope items and sizing it was measured with. */
  private measureSprint(
    snapshot: ProjectSnapshot,
    iteration: SnapshotIteration,
    now: Date
  ): { health: SprintHealth; items: SnapshotItem[]; size: (i: SnapshotItem) => number } {
    const start = dayStart(iteration.startDate);
    const items = snapshot.items.filter((i) => i.sprint?.iterationId === iteration.id);
    const points = items.length > 0 && items.every((i) => (i.points ?? i.estimate) !== undefined);
    const size = (i: SnapshotItem) => (points ? (sizeOf(i, "points") ?? 0) : 1);
    const sum = (list: SnapshotItem[]) => list.reduce((s, i) => s + size(i), 0);
    const health = assessSprintHealth({
      sprint: {
        id: iteration.id,
        title: iteration.title,
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + iteration.durationDays * MS_PER_DAY).toISOString(),
      },
      unit: points ? "points" : "items",
      scope: sum(items),
      completed: sum(items.filter((i) => i.state === "closed")),
      scopeAdded: sum(items.filter((i) => Date.parse(i.createdAt) > start)),
      now,
    });
    return { health, items, size };
  }

  // ---------------------------------------------------------------- sprint plan

  /**
   * Fits ranked ready work into `capacity` (default: recent average velocity).
   * Carry-over — open items already in the target sprint or stranded in finished
   * sprints — is committed first. Target = `sprintId`, else the next upcoming sprint,
   * else the running one. Read-only.
   */
  async sprintPlanPreview(
    projectId: string,
    options: { capacity?: number; sprintId?: string } = {}
  ): Promise<SprintPlanPreviewBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const target = this.planTarget(snapshot, now, options.sprintId);
    const iterations = snapshot.iterations;
    const sprintItems = snapshot.items.filter((i) => i.sprint !== undefined);

    const unit: "items" | "points" = snapshot.items.some(
      (i) => (i.points ?? i.estimate) !== undefined
    )
      ? "points"
      : "items";
    const unestimated: string[] = [];
    const sizeFor = (i: SnapshotItem): number => {
      const s = sizeOf(i, unit);
      if (s === undefined || s <= 0) {
        unestimated.push(issueRef(i.number));
        return 1;
      }
      return s;
    };

    const doneIds = new Set(iterations.filter((i) => i.done).map((i) => i.id));
    const history = iterations
      .filter((i) => i.done)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .map((it) =>
        sprintItems
          .filter((i) => i.sprint?.iterationId === it.id && i.state === "closed")
          .reduce((s, i) => s + (sizeOf(i, unit) ?? 1), 0)
      );

    const carry = sprintItems.filter(
      (i) =>
        i.state === "open" &&
        i.sprint !== undefined &&
        (i.sprint.iterationId === target?.id || doneIds.has(i.sprint.iterationId))
    );
    const open = snapshot.items.filter((i) => i.state === "open" && i.sprint === undefined);
    const notReady = { blocked: 0, claimed: 0, inReview: 0 };
    for (const i of open) {
      const why = notReadyReason(i);
      if (why === "blocked") notReady.blocked++;
      else if (why === "claimed") notReady.claimed++;
      else if (why === "inReview") notReady.inReview++;
    }
    const candidates = readyWork(open);

    const sized = new Map<string, number>();
    const carryOver = carry.map((i) => ({ ref: issueRef(i.number), size: sizeFor(i) }));
    const work = candidates.map((i) => {
      const entry = { ref: issueRef(i.number), size: sizeFor(i) };
      sized.set(entry.ref, entry.size);
      return entry;
    });
    const plan = previewSprintPlan({
      unit,
      velocityHistory: history,
      ...(options.capacity !== undefined ? { capacity: options.capacity } : {}),
      carryOver,
      candidates: work,
    });

    // Replay the fit so each deferral says how much room was left when it was skipped.
    const exclusions: PlanExclusion[] = [];
    let free = Math.max(0, plan.capacity - plan.carryOver.size);
    const proposed = new Set(plan.proposed);
    for (const w of work) {
      if (proposed.has(w.ref)) {
        free -= w.size;
      } else {
        exclusions.push({
          ref: w.ref,
          reason: `size ${w.size} ${unit} exceeds the ${Math.max(0, free)} left after carry-over and higher-ranked work.`,
        });
      }
    }

    const caveats = snapshotCaveats(snapshot);
    if (plan.velocity.sprintsSampled === 0 && options.capacity === undefined) {
      caveats.push("No finished sprints to derive velocity from; pass `capacity` explicitly.");
    }
    if (unestimated.length > 0) {
      caveats.push(
        `${countOf(unestimated.length, "item")} ${plural(unestimated.length, "has", "have")} no estimate and ${plural(unestimated.length, "was", "were")} sized 1.`
      );
    }
    if (snapshot.meta.truncation.items) {
      caveats.push("Backlog was capped: higher-priority work may be missing from the ranking.");
    }

    const nextActions: NextAction[] = [];
    if (target !== undefined && plan.proposed.length > 0) {
      nextActions.push({
        tool: "manage_sprints",
        args: {
          action: "add_issues",
          projectId: snapshot.meta.projectId,
          sprintId: target.id,
          issueIds: plan.proposed.map((r) => r.slice(1)),
        },
        effect: "write",
        reason: `Commit the ${countOf(plan.proposed.length, "item")} that fit capacity ${plan.capacity} ${unit} to "${target.title}".`,
      });
    } else if (target === undefined) {
      nextActions.push({
        tool: "manage_sprints",
        args: { action: "list", projectId: snapshot.meta.projectId, status: "planned" },
        effect: "read",
        reason:
          "No target sprint exists; list planned sprints or create one before committing this plan.",
      });
    }
    if (plan.velocity.sprintsSampled === 0 && options.capacity === undefined) {
      const everything = plan.carryOver.size + work.reduce((sum, w) => sum + w.size, 0);
      nextActions.push({
        tool: "analytics",
        args: {
          action: "sprint_plan_preview",
          projectId: snapshot.meta.projectId,
          capacity: Math.max(1, everything),
          ...(options.sprintId !== undefined ? { sprintId: options.sprintId } : {}),
        },
        effect: "read",
        reason: `No velocity history, so capacity is ${plan.capacity} ${unit}. Re-run with your team's real capacity in ${unit} (${Math.max(1, everything)} fits all ready work).`,
      });
    } else if (plan.overcommit.isOvercommitted) {
      nextActions.push({
        tool: "manage_issues",
        args: { action: "list", status: "open", limit: 50 },
        effect: "read",
        reason: `Carry-over plus backlog exceeds capacity by ${plan.overcommit.by} ${unit}; review what to drop or split.`,
      });
    }

    return {
      ...this.envelope(snapshot, now, caveats, nextActions),
      ...(target !== undefined ? { sprint: { id: target.id, title: target.title } } : {}),
      plan,
      exclusions,
      notReady,
      unestimated: [...new Set(unestimated)],
    };
  }

  private planTarget(
    snapshot: ProjectSnapshot,
    now: Date,
    sprintId?: string
  ): SnapshotIteration | undefined {
    if (sprintId !== undefined) return this.requireIteration(snapshot, now, sprintId);
    const upcoming = snapshot.iterations
      .filter((i) => dayStart(i.startDate) > now.getTime())
      .sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
    if (upcoming !== undefined) return upcoming;
    try {
      return this.requireIteration(snapshot, now);
    } catch (error) {
      if (error instanceof ValidationError) return undefined;
      throw error;
    }
  }

  // --------------------------------------------------------------------- swarm

  /**
   * Which agents need a decision: budget exhausted/near, blocked, stale (team policy, per-role
   * limit) or idle while ready work waits. One row per agent by the one health rule shared with
   * swarm status and the insights, most urgent first, paged by `page` (omitted: every row), and
   * collapsed into one group per reason with a single bulk call. Healthy agents are only counted.
   */
  async swarmAttention(
    projectId: string,
    page?: { limit: number; cursor?: string; view?: ListView }
  ): Promise<SwarmAttentionBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const policy = await this.stalePolicy();
    const ready = readyWork(snapshot.items);
    const reviewItems = snapshot.items.filter((i) => i.state === "open" && isInReview(i));
    const oldestReview = reviewItems.reduce<number | undefined>((oldest, i) => {
      const age = minutesBetween(reviewWaitingSince(i), now);
      return oldest === undefined || age > oldest ? age : oldest;
    }, undefined);

    const { fleet, healthy, groups, attention } = buildSwarmAttention({
      snapshot,
      policy,
      now,
      readyCount: ready.length,
      ...(page === undefined ? {} : { page }),
    });

    const swarm: SwarmAttention = {
      asOf: now.toISOString(),
      agentsTotal: snapshot.agents.length,
      healthy,
      fleet,
      groups,
      attention,
      reviewQueue: {
        depth: reviewItems.length,
        ...(oldestReview !== undefined ? { oldestMinutes: oldestReview } : {}),
        items: this.reviewQueueItems(snapshot, reviewItems, now),
      },
      unclaimedReady: ready.length,
    };

    const caveats = snapshotCaveats(snapshot);
    const registryError = snapshot.platform.registryError;
    if (snapshot.meta.truncation.items) {
      caveats.push("Ready-work and review-queue counts come from a capped item list.");
    }
    // The groups carry their own bulk calls; the brief leads with the most urgent one only.
    const nextActions = [
      ...(groups[0]?.next.slice(0, 1) ?? []),
      ...(swarm.reviewQueue.items[0]?.next.slice(0, 1) ?? []),
    ].slice(0, LIST_CAP);
    if (registryError !== undefined) {
      nextActions.unshift({
        tool: "agent_manage",
        args: { action: "list" },
        effect: "read",
        reason: "The registry could not be read for this brief; list agents directly to confirm.",
      });
    }
    return {
      ...this.envelope(snapshot, now, caveats, nextActions),
      swarm,
      ...(registryError !== undefined ? { registryError } : {}),
    };
  }

  /**
   * Every task awaiting review, longest wait first, each with the calls a reviewer makes:
   * take it from the queue, judge the work, approve. A reviewer that submitted the work is
   * never named (self-approval is refused); with no reviewer agent the first call registers one.
   */
  private reviewQueueItems(
    snapshot: ProjectSnapshot,
    reviewItems: readonly SnapshotItem[],
    now: Date
  ): SwarmAttention["reviewQueue"]["items"] {
    const reviewers = snapshot.agents
      .filter((a) => a.role === "reviewer")
      .sort((a, b) => Number(b.status === "idle") - Number(a.status === "idle"));
    return reviewItems
      .map((item) => ({ item, waitingMinutes: minutesBetween(reviewWaitingSince(item), now) }))
      .sort((a, b) => b.waitingMinutes - a.waitingMinutes || a.item.number - b.item.number)
      .map(({ item, waitingMinutes }) => {
        const taskId = String(item.number);
        const submittedBy =
          item.claimedBy ?? snapshot.agents.find((a) => a.currentTaskId === taskId)?.id;
        const reviewer = reviewers.find((a) => a.id !== submittedBy);
        const validate: NextAction = {
          tool: "agent_work",
          args: { action: "validate_work_product", taskId },
          effect: "read",
          reason: `Judge the work submitted for ${issueRef(item.number)} before deciding.`,
        };
        const next: NextAction[] =
          reviewer === undefined
            ? [
                {
                  tool: "agent_work",
                  args: { action: "register", name: "reviewer", role: "reviewer" },
                  effect: "write",
                  reason: "No reviewer agent other than the submitter exists: register one.",
                },
                validate,
              ]
            : [
                {
                  tool: "agent_work",
                  args: {
                    action: "checkout_task",
                    agentId: reviewer.id,
                    projectId: snapshot.meta.projectId,
                    reviewQueue: true,
                  },
                  effect: "write",
                  reason: `Have ${reviewer.id} take the next submitted task from the review queue.`,
                },
                validate,
                {
                  tool: "agent_work",
                  args: { action: "approve_task", reviewerId: reviewer.id, taskId },
                  effect: "write",
                  reason: `Approve ${issueRef(item.number)} once validation passes (reject_task with feedback otherwise).`,
                },
              ];
        return {
          taskId,
          number: item.number,
          title: item.title,
          url: item.url,
          waitingMinutes,
          ...(submittedBy === undefined ? {} : { submittedBy }),
          next,
        };
      });
  }

  // -------------------------------------------------------------------- budget

  /** Token burn rolled up to budget owners (root ancestors), most urgent first. */
  async fleetBudget(projectId: string): Promise<FleetBudgetBrief> {
    const snapshot = await this.snapshots.take(projectId);
    const now = this.clock();
    const byOwner = new Map<string, BudgetOwnerInput>();
    const unbudgetedRoots: string[] = [];
    const agentsById = new Map(snapshot.agents.map((a) => [a.id, a]));
    for (const agent of snapshot.agents) {
      const owned = this.ownedBudget(agent, agentsById, now);
      if (owned === undefined) {
        if (agent.parentId === undefined) unbudgetedRoots.push(agent.id);
        continue;
      }
      // The owner's own record is authoritative; a subagent only fills in if the owner is absent.
      if (owned.agentId === agent.id || !byOwner.has(owned.agentId)) {
        byOwner.set(owned.agentId, owned);
      }
    }
    const fleet = summarizeFleetBudget([...byOwner.values()], now);
    const caveats = snapshotCaveats(snapshot);
    if (unbudgetedRoots.length > 0) {
      caveats.push(
        `${countOf(unbudgetedRoots.length, "agent")} ${plural(unbudgetedRoots.length, "has", "have")} no budget and ${plural(unbudgetedRoots.length, "is", "are")} not counted: ${unbudgetedRoots.slice(0, LIST_CAP).join(", ")}.`
      );
    }
    caveats.push(
      "Exhaustion times are linear projections: tokens used so far divided by time since the budget window began (last reset, else registration). Recent bursts or idle spells are not reflected; no projection is shown without spend."
    );
    const nextActions: NextAction[] = fleet.owners
      .filter((o) => o.state !== "ok")
      .slice(0, LIST_CAP)
      .map((o) => ({
        tool: "agent_manage",
        args: { action: "get_budget", agentId: o.agentId },
        effect: "read" as const,
        reason:
          o.state === "exhausted"
            ? `${o.agentId} is out of budget (${o.usagePercent}% used); decide whether to raise it with set_budget.`
            : `${o.agentId} is at ${o.usagePercent}% of its budget.`,
      }));
    return { ...this.envelope(snapshot, now, caveats, nextActions), fleet };
  }

  private ownedBudget(
    agent: SnapshotAgent,
    byId: ReadonlyMap<string, SnapshotAgent>,
    now: Date
  ): BudgetOwnerInput | undefined {
    const b = agent.budget;
    if (b === undefined) return undefined;
    const ownerId = b.ownerId ?? agent.id;
    const since = b.lastResetAt ?? (byId.get(ownerId) ?? agent).registeredAt;
    const projectedExhaustionAt = projectExhaustionAt({
      usedTokens: b.used,
      totalTokens: b.total,
      since,
      now,
    });
    return {
      agentId: ownerId,
      totalTokens: b.total,
      usedTokens: b.used,
      warningFraction: b.warningFraction ?? DEFAULT_WARNING_FRACTION,
      ...(projectedExhaustionAt !== undefined ? { projectedExhaustionAt } : {}),
    };
  }

  // ------------------------------------------------------------------ envelope

  private envelope(
    snapshot: ProjectSnapshot,
    now: Date,
    caveats: string[],
    nextActions: NextAction[]
  ): BriefEnvelope {
    return {
      generatedAt: now.toISOString(),
      projectId: snapshot.meta.projectId,
      snapshot: {
        takenAt: snapshot.meta.takenAt,
        complete: isComplete(snapshot),
        truncation: snapshot.meta.truncation,
        graphqlCost: snapshot.meta.graphqlCost,
      },
      caveats,
      nextActions,
    };
  }
}
