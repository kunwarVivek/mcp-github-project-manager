import {
  type PlanExclusion,
  previewSprintPlan,
  type SprintPlanPreviewBrief,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { ValidationError } from "../../domain/errors";
import type {
  ProjectSnapshot,
  SnapshotItem,
  SnapshotIteration,
} from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { dayStart, issueRef, notReadyReason, readyWork, sizeOf, snapshotCaveats } from "./helpers";
import { envelope, requireIteration } from "./shared";
import type { BriefDeps } from "./types";

/** Points when any item is estimated, else item counts: the unit capacity is measured in. */
export function planUnit(snapshot: ProjectSnapshot): "items" | "points" {
  return snapshot.items.some((i) => (i.points ?? i.estimate) !== undefined) ? "points" : "items";
}

/** Completed amount per finished sprint, oldest first. */
export function velocityHistory(snapshot: ProjectSnapshot, unit: "items" | "points"): number[] {
  return snapshot.iterations
    .filter((i) => i.done)
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((it) =>
      snapshot.items
        .filter((i) => i.sprint?.iterationId === it.id && i.state === "closed")
        .reduce((s, i) => s + (sizeOf(i, unit) ?? 1), 0)
    );
}

/**
 * Fits ranked ready work into `capacity` (default: recent average velocity).
 * Carry-over — open items already in the target sprint or stranded in finished
 * sprints — is committed first. Target = `sprintId`, else the next upcoming sprint,
 * else the running one. Read-only.
 */
export async function sprintPlanPreview(
  deps: BriefDeps,
  projectId: string,
  options: { capacity?: number; sprintId?: string } = {}
): Promise<SprintPlanPreviewBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const target = planTarget(snapshot, now, options.sprintId);
  const iterations = snapshot.iterations;
  const sprintItems = snapshot.items.filter((i) => i.sprint !== undefined);

  const unit = planUnit(snapshot);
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
  const history = velocityHistory(snapshot, unit);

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
    ...envelope(snapshot, now, caveats, nextActions),
    ...(target !== undefined ? { sprint: { id: target.id, title: target.title } } : {}),
    plan,
    exclusions,
    notReady,
    unestimated: [...new Set(unestimated)],
  };
}

function planTarget(
  snapshot: ProjectSnapshot,
  now: Date,
  sprintId?: string
): SnapshotIteration | undefined {
  if (sprintId !== undefined) return requireIteration(snapshot, now, sprintId);
  const upcoming = snapshot.iterations
    .filter((i) => dayStart(i.startDate) > now.getTime())
    .sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
  if (upcoming !== undefined) return upcoming;
  try {
    return requireIteration(snapshot, now);
  } catch (error) {
    if (error instanceof ValidationError) return undefined;
    throw error;
  }
}
