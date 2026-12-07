import { z } from "zod";
import { NextActionSchema } from "../contract/actions";

export const ReleaseBlockerSchema = z.object({
  kind: z.enum(["open_issue", "open_pr", "failing_ci", "unreviewed_pr", "missing_notes"]),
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
    blocking: z.array(ReleaseBlockerSchema),
  })
  .refine((v) => v.ready === (v.blocking.length === 0), {
    message: "ready must be true exactly when nothing is blocking",
    path: ["ready"],
  });
export type ReleaseReadiness = z.infer<typeof ReleaseReadinessSchema>;

export function buildReleaseReadiness(
  blocking: ReleaseBlocker[],
  now: Date,
  milestone?: string
): ReleaseReadiness {
  return {
    ...(milestone !== undefined ? { milestone } : {}),
    checkedAt: now.toISOString(),
    ready: blocking.length === 0,
    blocking,
  };
}
