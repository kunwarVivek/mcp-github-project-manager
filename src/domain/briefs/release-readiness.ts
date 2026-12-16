import { z } from "zod";
import { NextActionSchema } from "../contract/actions";

export const ReleaseBlockerSchema = z.object({
  kind: z.enum(["open_issue", "open_pr", "failing_ci", "unreviewed_pr"]),
  ref: z.string().min(1),
  reason: z.string().min(1),
  next: NextActionSchema.optional(),
});
export type ReleaseBlocker = z.infer<typeof ReleaseBlockerSchema>;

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
  complete = true
): ReleaseReadiness {
  const verdict = blocking.length > 0 ? "blocked" : complete ? "ready" : "unknown";
  return {
    ...(milestone !== undefined ? { milestone } : {}),
    checkedAt: now.toISOString(),
    ready: verdict === "ready",
    verdict,
    blocking,
  };
}
