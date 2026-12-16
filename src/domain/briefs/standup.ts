import { z } from "zod";
import { BriefDecisionSchema, dedupeRefs, IssueRefSchema, isoDateTime } from "./common";

const refs = z.array(IssueRefSchema);

export const StandupSchema = z.object({
  since: isoDateTime,
  shipped: refs,
  newlyBlocked: refs,
  newRisks: refs,
  resolvedRisks: refs,
  inReview: refs,
  decisionsNeeded: z.array(BriefDecisionSchema),
});
export type Standup = z.infer<typeof StandupSchema>;

/** Each section lists an issue once; an issue that shipped is no longer blocked, at risk or in review. */
export function buildStandup(input: Standup): Standup {
  const shipped = dedupeRefs(input.shipped);
  const done = new Set(shipped.map((r) => r.number));
  const open = (list: Standup["shipped"]) => dedupeRefs(list).filter((r) => !done.has(r.number));
  return {
    since: input.since,
    shipped,
    newlyBlocked: open(input.newlyBlocked),
    newRisks: open(input.newRisks),
    resolvedRisks: dedupeRefs(input.resolvedRisks),
    inReview: open(input.inReview),
    decisionsNeeded: input.decisionsNeeded,
  };
}
