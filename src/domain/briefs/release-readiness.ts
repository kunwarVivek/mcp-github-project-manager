import { z } from "zod";
import { NextActionSchema } from "../contract/actions";

const GATE_BLOCKER_LIMIT = 5;

export const ReleaseBlockerSchema = z.object({
  kind: z.enum(["open_issue", "open_pr", "failing_ci", "unreviewed_pr", "missing_notes"]),
  ref: z.string().min(1),
  reason: z.string().min(1),
  next: NextActionSchema.optional(),
});
export type ReleaseBlocker = z.infer<typeof ReleaseBlockerSchema>;

export const ReleaseGateNameSchema = z.enum(["scope", "ci", "review", "notes"]);
export type ReleaseGateName = z.infer<typeof ReleaseGateNameSchema>;

export const ReleaseGateSchema = z.object({
  gate: ReleaseGateNameSchema,
  status: z.enum(["pass", "fail", "unknown"]),
  /** The top blockers by priority then age; `more` counts the rest. */
  blockers: z
    .array(
      z.object({
        ref: z.string().min(1),
        reason: z.string().min(1),
        priority: z.string().min(1).optional(),
        ageHours: z.number().nonnegative().optional(),
        next: NextActionSchema.optional(),
      })
    )
    .max(GATE_BLOCKER_LIMIT),
  more: z.number().int().nonnegative(),
});
export type ReleaseGate = z.infer<typeof ReleaseGateSchema>;

export const ReleaseReadinessSchema = z
  .object({
    milestone: z.string().optional(),
    checkedAt: z.iso.datetime({ offset: true }),
    ready: z.boolean(),
    /**
     * `ready` / `blocked` are confirmed. `unknown`: nothing blocking was found but the read was
     * incomplete (a capped list or an unreadable source), so readiness is not established.
     */
    verdict: z.enum(["ready", "blocked", "unknown"]),
    blocking: z.array(ReleaseBlockerSchema),
    /** Blockers grouped by gate (scope, ci, review, notes). */
    gates: z.array(ReleaseGateSchema).optional(),
  })
  .refine((v) => v.ready === (v.verdict === "ready"), {
    message: "ready must be true exactly when the verdict is ready",
    path: ["ready"],
  })
  .refine((v) => (v.verdict === "blocked") === v.blocking.length > 0, {
    message: "blocked exactly when something is blocking; ready and unknown have no blockers",
    path: ["verdict"],
  });
export type ReleaseReadiness = z.infer<typeof ReleaseReadinessSchema>;

/** `complete: false` (capped list, unreadable source) never yields `ready`: an empty blocker list is then unconfirmed. */
export function buildReleaseReadiness(
  blocking: ReleaseBlocker[],
  now: Date,
  milestone?: string,
  complete = true,
  gates?: ReleaseGate[]
): ReleaseReadiness {
  const verdict = blocking.length > 0 ? "blocked" : complete ? "ready" : "unknown";
  return {
    ...(milestone !== undefined ? { milestone } : {}),
    checkedAt: now.toISOString(),
    ready: verdict === "ready",
    verdict,
    blocking,
    ...(gates !== undefined ? { gates } : {}),
  };
}

export interface GateBlocker extends ReleaseBlocker {
  /** "P0".."P3" or critical/high/medium/low; unknown ranks last. */
  priority?: string;
  ageHours?: number;
}

const GATE_BY_KIND: Record<ReleaseBlocker["kind"], ReleaseGateName> = {
  open_issue: "scope",
  open_pr: "scope",
  failing_ci: "ci",
  unreviewed_pr: "review",
  missing_notes: "notes",
};

function priorityRank(priority: string | undefined): number {
  if (priority === undefined) return Number.MAX_SAFE_INTEGER;
  const p = priority.trim().toLowerCase();
  const named = ["critical", "high", "medium", "low"].indexOf(p);
  if (named >= 0) return named;
  const m = /^p(\d)$/.exec(p);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * One entry per gate. A gate with blockers fails and lists the top five (priority, then oldest);
 * one without passes, or is `unknown` when the read was incomplete. The notes gate depends only
 * on the release read (`notesRead`, default `complete`), so an unreadable release never turns the
 * scope/ci/review gates unknown, nor a capped snapshot the notes gate.
 */
export function buildReleaseGates(
  blockers: readonly GateBlocker[],
  complete = true,
  notesRead = complete
): ReleaseGate[] {
  const names: ReleaseGateName[] = ["scope", "ci", "review", "notes"];
  return names.map((gate) => {
    const mine = blockers
      .filter((b) => GATE_BY_KIND[b.kind] === gate)
      .sort(
        (a, b) =>
          priorityRank(a.priority) - priorityRank(b.priority) ||
          (b.ageHours ?? 0) - (a.ageHours ?? 0) ||
          a.ref.localeCompare(b.ref)
      );
    const read = gate === "notes" ? notesRead : complete;
    const status = mine.length > 0 ? "fail" : read ? "pass" : "unknown";
    return {
      gate,
      status,
      blockers: mine.slice(0, GATE_BLOCKER_LIMIT).map((b) => ({
        ref: b.ref,
        reason: b.reason,
        ...(b.priority !== undefined ? { priority: b.priority } : {}),
        ...(b.ageHours !== undefined ? { ageHours: b.ageHours } : {}),
        ...(b.next !== undefined ? { next: b.next } : {}),
      })),
      more: Math.max(0, mine.length - GATE_BLOCKER_LIMIT),
    };
  });
}
