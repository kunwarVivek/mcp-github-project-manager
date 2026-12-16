import { z } from "zod";
import { NextActionSchema } from "../contract/actions";
import type { Insight } from "../insights";
import { InsightRoleSchema } from "../insights/types";

export const isoDateTime = z.iso.datetime({ offset: true });

/** A task as a brief shows it: enough to name it and link it, never a raw GitHub payload. */
export const IssueRefSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string().min(1),
  owner: z.string().min(1).optional(),
});
export type IssueRef = z.infer<typeof IssueRefSchema>;

/** Keep the first ref per issue number, preserving order. */
export function dedupeRefs<T extends { number: number }>(refs: readonly T[]): T[] {
  const seen = new Set<number>();
  const out: T[] = [];
  for (const ref of refs) {
    if (seen.has(ref.number)) continue;
    seen.add(ref.number);
    out.push(ref);
  }
  return out;
}

/**
 * A choice a person must make. Same shape as `Insight.decision`, so a brief carries an
 * insight's decision unchanged. `InsightDecision` is the insights contract type.
 */
export const BriefDecisionSchema = z.object({
  question: z.string().min(1),
  options: z
    .array(
      z.object({
        label: z.string().min(1),
        consequence: z.string().min(1),
        next: NextActionSchema.optional(),
      })
    )
    .min(1),
  decideBy: isoDateTime.optional(),
  owner: z.object({ login: z.string().min(1).optional(), role: InsightRoleSchema }).optional(),
});
export type BriefDecision = z.infer<typeof BriefDecisionSchema>;
export type InsightDecision = NonNullable<Insight["decision"]>;
