import { z } from "zod";
import { IssueRefSchema } from "./common";

export const BACKLOG_PROBLEMS = ["unprioritized", "unestimated", "stale", "orphaned"] as const;
export const BacklogProblemSchema = z.enum(BACKLOG_PROBLEMS);
export type BacklogProblem = z.infer<typeof BacklogProblemSchema>;

export const BacklogHealthSchema = z.object({
  total: z.number().int().nonnegative(),
  counts: z.object({
    unprioritized: z.number().int().nonnegative(),
    unestimated: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    orphaned: z.number().int().nonnegative(),
  }),
  /** Up to `topPerProblem` items per problem, oldest first. */
  top: z.object({
    unprioritized: z.array(IssueRefSchema),
    unestimated: z.array(IssueRefSchema),
    stale: z.array(IssueRefSchema),
    orphaned: z.array(IssueRefSchema),
  }),
});
export type BacklogHealth = z.infer<typeof BacklogHealthSchema>;

export interface BacklogEntry {
  ref: z.infer<typeof IssueRefSchema>;
  priority?: string;
  estimate?: number;
  updatedAt: string;
  /** Linked to a milestone, sprint or parent. */
  attached: boolean;
}

/** Open backlog items: unprioritized, unestimated, idle for `staleDays`, attached to nothing. */
export function buildBacklogHealth(
  items: readonly BacklogEntry[],
  now: Date,
  options: { staleDays?: number; topPerProblem?: number } = {}
): BacklogHealth {
  const staleMs = (options.staleDays ?? 30) * 86_400_000;
  const limit = options.topPerProblem ?? 5;
  const oldestFirst = [...items].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  const matches: Record<BacklogProblem, (i: BacklogEntry) => boolean> = {
    unprioritized: (i) => i.priority === undefined,
    unestimated: (i) => i.estimate === undefined,
    stale: (i) => now.getTime() - Date.parse(i.updatedAt) > staleMs,
    orphaned: (i) => !i.attached,
  };
  const counts = { unprioritized: 0, unestimated: 0, stale: 0, orphaned: 0 };
  const top: BacklogHealth["top"] = { unprioritized: [], unestimated: [], stale: [], orphaned: [] };
  for (const problem of BACKLOG_PROBLEMS) {
    const hits = oldestFirst.filter(matches[problem]);
    counts[problem] = hits.length;
    top[problem] = hits.slice(0, limit).map((i) => i.ref);
  }
  return { total: items.length, counts, top };
}

// ---------------------------------------------------------------- PRD funnel

export const PRD_STAGES = [
  "drafted",
  "tasks_generated",
  "materialized",
  "in_progress",
  "done",
] as const;
export const PrdStageSchema = z.enum(PRD_STAGES);
export type PrdStage = z.infer<typeof PrdStageSchema>;

export const PrdFunnelSchema = z.object({
  prds: z.array(
    z.object({
      number: z.number().int().positive(),
      title: z.string(),
      stage: PrdStageSchema,
      tasks: z.object({
        total: z.number().int().nonnegative(),
        open: z.number().int().nonnegative(),
        closed: z.number().int().nonnegative(),
      }),
    })
  ),
});
export type PrdFunnel = z.infer<typeof PrdFunnelSchema>;

/**
 * drafted: no task list yet; tasks_generated: a task list is stored but no issue exists;
 * materialized: issues exist, none started or closed; in_progress: some started or closed;
 * done: issues exist and all are closed.
 */
export function prdStage(input: {
  tasksGenerated: boolean;
  tasks: { total: number; open: number; closed: number };
  anyStarted: boolean;
}): PrdStage {
  const { total, open, closed } = input.tasks;
  if (total === 0) return input.tasksGenerated ? "tasks_generated" : "drafted";
  if (open === 0 && closed === total) return "done";
  return closed > 0 || input.anyStarted ? "in_progress" : "materialized";
}

/** Earliest stage first, so stuck PRDs lead; then by number. */
export function buildPrdFunnel(prds: PrdFunnel["prds"]): PrdFunnel {
  const rank = (s: PrdStage) => PRD_STAGES.indexOf(s);
  return { prds: [...prds].sort((a, b) => rank(a.stage) - rank(b.stage) || a.number - b.number) };
}
