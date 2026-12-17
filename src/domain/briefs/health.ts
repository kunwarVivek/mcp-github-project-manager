import { z } from "zod";
import { countOf } from "../text";
import { IssueRefSchema } from "./common";

export const HealthVerdictSchema = z.enum(["on_track", "at_risk", "off_track", "done", "unknown"]);
export type HealthVerdict = z.infer<typeof HealthVerdictSchema>;

/** A verdict is never bare: it always says why. */
export const VerdictWithRationaleSchema = z.object({
  verdict: HealthVerdictSchema,
  rationale: z.string().min(1),
});

const MS_PER_DAY = 86_400_000;
const iso = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------- milestone

export const MilestoneHealthSchema = z.object({
  milestone: z.object({
    number: z.number().int().optional(),
    title: z.string(),
    dueOn: iso.optional(),
  }),
  verdict: HealthVerdictSchema,
  rationale: z.string().min(1),
  progress: z.object({
    open: z.number().int().nonnegative(),
    closed: z.number().int().nonnegative(),
    percent: z.number().min(0).max(100),
  }),
  /** Items closed per day over the sampling window; absent when there is no history. */
  throughputPerDay: z.number().nonnegative().optional(),
  /** True when the item list was capped: closed history is incomplete, so the rate is a lower bound. */
  throughputLowerBound: z.boolean().optional(),
  projectedFinish: iso.optional(),
  /** projectedFinish - dueOn in whole days (positive = late). */
  slipDays: z.number().int().optional(),
  /** Exactly one of daysRemaining (>= 0) / daysOverdue (> 0) is present when dueOn is known. */
  daysRemaining: z.number().int().nonnegative().optional(),
  daysOverdue: z.number().int().positive().optional(),
  /** Earliest due date recorded in the daily history: the commitment baseline. Absent without history. */
  originalDueOn: iso.optional(),
  /** Days the forecast moved in the last 7 days (positive = slipped); needs two recorded forecasts. */
  slipDelta7d: z.number().int().optional(),
  /** Items (open + closed) now minus at the first recorded day. */
  scopeAddedSinceBaseline: z.number().int().optional(),
  /** The first recorded day for the milestone, the date `scopeAddedSinceBaseline` counts from. */
  scopeBaselineDay: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type MilestoneHealth = z.infer<typeof MilestoneHealthSchema>;

export interface MilestoneHealthInput {
  milestone: { number?: number; title: string; dueOn?: string };
  open: number;
  closed: number;
  /** Items closed per day; undefined = no usable history. */
  throughputPerDay?: number;
  now: Date;
  /** Slip (days) up to which a late projection is "at risk" rather than "off track". Default 3. */
  atRiskSlipDays?: number;
}

export function assessMilestoneHealth(input: MilestoneHealthInput): MilestoneHealth {
  const { milestone, open, closed, now } = input;
  const total = open + closed;
  const percent = total === 0 ? 0 : Math.round((closed / total) * 100);
  const tolerance = input.atRiskSlipDays ?? 3;
  const base = { milestone, progress: { open, closed, percent } };
  const rate = input.throughputPerDay;
  const due = milestone.dueOn === undefined ? undefined : Date.parse(milestone.dueOn);

  const dueFields: { daysRemaining?: number; daysOverdue?: number } = {};
  if (due !== undefined) {
    const diffDays = (due - now.getTime()) / MS_PER_DAY;
    if (diffDays >= 0) dueFields.daysRemaining = Math.floor(diffDays);
    else dueFields.daysOverdue = Math.ceil(-diffDays);
  }
  const withRate = rate === undefined ? {} : { throughputPerDay: rate };

  if (open === 0 && total > 0) {
    return {
      ...base,
      ...dueFields,
      ...withRate,
      verdict: "done",
      rationale: `All ${total} items closed.`,
    };
  }

  let projectedFinish: string | undefined;
  if (rate !== undefined && rate > 0) {
    projectedFinish = new Date(now.getTime() + (open / rate) * MS_PER_DAY).toISOString();
  }
  const finish = projectedFinish === undefined ? {} : { projectedFinish };

  if (due === undefined) {
    return {
      ...base,
      ...finish,
      ...withRate,
      verdict: "unknown",
      rationale: "No due date set; cannot judge schedule.",
    };
  }
  if (dueFields.daysOverdue !== undefined) {
    return {
      ...base,
      ...dueFields,
      ...finish,
      ...withRate,
      verdict: "off_track",
      rationale: `${countOf(open, "item")} still open, ${countOf(dueFields.daysOverdue, "day")} past due.`,
    };
  }
  if (rate === undefined) {
    return {
      ...base,
      ...dueFields,
      ...withRate,
      verdict: "unknown",
      rationale: "No completion history to project a finish date.",
    };
  }
  if (rate === 0 || projectedFinish === undefined) {
    return {
      ...base,
      ...dueFields,
      ...withRate,
      verdict: "off_track",
      rationale: `${countOf(open, "item")} open and nothing completed in the sampling window.`,
    };
  }
  const slipDays = Math.ceil((Date.parse(projectedFinish) - due) / MS_PER_DAY);
  const verdict: HealthVerdict =
    slipDays <= 0 ? "on_track" : slipDays <= tolerance ? "at_risk" : "off_track";
  const rationale =
    slipDays <= 0
      ? `At ${rate.toFixed(2)} items/day the remaining ${open} finish before the due date.`
      : `At ${rate.toFixed(2)} items/day the remaining ${open} finish ~${countOf(slipDays, "day")} after the due date.`;
  return { ...base, ...dueFields, ...withRate, projectedFinish, slipDays, verdict, rationale };
}

// -------------------------------------------------------------------- sprint

const SprintItemSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  owner: z.string().min(1).optional(),
  ageHours: z.number().nonnegative(),
  reason: z.string().min(1).optional(),
});
export type SprintBriefItem = z.infer<typeof SprintItemSchema>;

/** Every sprint item that needs a look sits in one group; healthy in-flight work is `inProgress`. */
export const SprintGroupsSchema = z.object({
  blocked: z.array(SprintItemSchema),
  unclaimed: z.array(SprintItemSchema),
  inReview: z.array(SprintItemSchema),
  idle: z.array(SprintItemSchema),
  inProgress: z.array(SprintItemSchema),
});
export type SprintGroups = z.infer<typeof SprintGroupsSchema>;

export const BlockedCauseSchema = z.enum([
  "dependency",
  "review",
  "ci_red",
  "agent_blocked",
  "decision",
]);
export type BlockedCause = z.infer<typeof BlockedCauseSchema>;

/** One root cause and everything it holds up. */
export const BlockedByCauseSchema = z.object({
  cause: BlockedCauseSchema,
  /** What to unblock: an issue/PR ref, an agent id, or the pending decision. */
  root: z.string().min(1),
  owner: z.string().min(1).optional(),
  blocked: z.array(IssueRefSchema).min(1),
});
export type BlockedByCause = z.infer<typeof BlockedByCauseSchema>;

export interface BlockedEntry {
  cause: BlockedCause;
  root: string;
  owner?: string;
  blocked: z.infer<typeof IssueRefSchema>;
}

/** Folds entries sharing a cause and root into one row (blocked issues deduped); the biggest blocker first. */
export function groupBlockedByCause(entries: readonly BlockedEntry[]): BlockedByCause[] {
  const rows = new Map<string, BlockedByCause>();
  for (const e of entries) {
    const key = `${e.cause}\u0000${e.root}`;
    const row = rows.get(key);
    if (row === undefined) {
      rows.set(key, {
        cause: e.cause,
        root: e.root,
        ...(e.owner !== undefined ? { owner: e.owner } : {}),
        blocked: [e.blocked],
      });
    } else if (!row.blocked.some((b) => b.number === e.blocked.number)) {
      row.blocked.push(e.blocked);
    }
  }
  return [...rows.values()].sort(
    (a, b) => b.blocked.length - a.blocked.length || a.root.localeCompare(b.root)
  );
}

export const SprintHealthSchema = z.object({
  sprint: z.object({ id: z.string(), title: z.string(), startsAt: iso, endsAt: iso }),
  unit: z.enum(["items", "points"]),
  verdict: HealthVerdictSchema,
  rationale: z.string().min(1),
  scope: z.number().nonnegative(),
  completed: z.number().nonnegative(),
  remaining: z.number().nonnegative(),
  /** Scope that arrived during the sprint, as far as the read can tell (see the brief's caveats). */
  scopeAdded: z.number().nonnegative().optional(),
  /** Absent: removal from a sprint is not observable from a point-in-time read. */
  scopeRemoved: z.number().nonnegative().optional(),
  burndown: z.object({
    idealRemaining: z.number().nonnegative(),
    /** remaining - idealRemaining (positive = behind). */
    delta: z.number(),
    verdict: HealthVerdictSchema,
  }),
  daysLeft: z.number().int().nonnegative(),
  projectedSpill: z.number().nonnegative(),
  /** The sprint's goal; absent when none was set. */
  goal: z.string().min(1).optional(),
  groups: SprintGroupsSchema.optional(),
  blockedByCause: z.array(BlockedByCauseSchema).optional(),
});
export type SprintHealth = z.infer<typeof SprintHealthSchema>;

export interface SprintHealthInput {
  sprint: { id: string; title: string; startsAt: string; endsAt: string };
  unit: "items" | "points";
  /** Current total scope (after additions/removals). */
  scope: number;
  completed: number;
  scopeAdded?: number;
  scopeRemoved?: number;
  now: Date;
  /** Behind-ideal fraction of scope tolerated as on_track / at_risk. Defaults 0.1 / 0.2. */
  tolerance?: { onTrack: number; atRisk: number };
}

export function assessSprintHealth(input: SprintHealthInput): SprintHealth {
  const { sprint, scope, completed, now } = input;
  const start = Date.parse(sprint.startsAt);
  const end = Date.parse(sprint.endsAt);
  const span = Math.max(1, end - start);
  const elapsed = Math.min(1, Math.max(0, (now.getTime() - start) / span));
  const remaining = Math.max(0, scope - completed);
  const idealRemaining = Math.round(scope * (1 - elapsed) * 100) / 100;
  const delta = Math.round((remaining - idealRemaining) * 100) / 100;
  const daysLeft = Math.max(0, Math.ceil((end - now.getTime()) / MS_PER_DAY));
  const elapsedDays = Math.max(0, (now.getTime() - start) / MS_PER_DAY);
  const rate = elapsedDays > 0 ? completed / elapsedDays : 0;
  const projectedSpill = Math.round(Math.max(0, remaining - rate * daysLeft) * 100) / 100;
  const tol = input.tolerance ?? { onTrack: 0.1, atRisk: 0.2 };

  let burn: HealthVerdict;
  if (scope === 0) burn = "unknown";
  else if (remaining === 0) burn = "done";
  else if (now.getTime() >= end) burn = "off_track";
  else if (delta / scope <= tol.onTrack) burn = "on_track";
  else if (delta / scope <= tol.atRisk) burn = "at_risk";
  else burn = "off_track";

  const rationale: Record<HealthVerdict, string> = {
    done: `All ${scope} ${input.unit} completed.`,
    unknown: "Sprint has no scope.",
    on_track: `${remaining} ${input.unit} remain against an ideal ${idealRemaining}.`,
    at_risk: `${delta} ${input.unit} behind the ideal burndown (${remaining} remain, ideal ${idealRemaining}).`,
    off_track:
      now.getTime() >= end
        ? `Sprint ended with ${remaining} ${input.unit} unfinished.`
        : `${delta} ${input.unit} behind the ideal burndown; ~${projectedSpill} projected to spill.`,
  };

  return {
    sprint,
    unit: input.unit,
    verdict: burn,
    rationale: rationale[burn],
    scope,
    completed,
    remaining,
    ...(input.scopeAdded !== undefined ? { scopeAdded: input.scopeAdded } : {}),
    ...(input.scopeRemoved !== undefined ? { scopeRemoved: input.scopeRemoved } : {}),
    burndown: { idealRemaining, delta, verdict: burn },
    daysLeft,
    projectedSpill,
  };
}

/** Worst verdict wins (off_track > at_risk > on_track); `done`/`unknown` are ignored unless nothing else. */
export function worstVerdict(verdicts: readonly HealthVerdict[]): HealthVerdict {
  if (verdicts.includes("off_track")) return "off_track";
  if (verdicts.includes("at_risk")) return "at_risk";
  if (verdicts.includes("on_track")) return "on_track";
  if (verdicts.length > 0 && verdicts.every((v) => v === "done")) return "done";
  return "unknown";
}
