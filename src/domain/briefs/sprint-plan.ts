import { z } from "zod";

export const SprintPlanPreviewSchema = z.object({
  unit: z.enum(["items", "points"]),
  velocity: z.object({
    average: z.number().nonnegative(),
    last: z.number().nonnegative().optional(),
    sprintsSampled: z.number().int().nonnegative(),
  }),
  capacity: z.number().nonnegative(),
  carryOver: z.object({ refs: z.array(z.string()), size: z.number().nonnegative() }),
  /** Candidates that fit the remaining capacity, in the order given. */
  proposed: z.array(z.string()),
  /** Candidates that do not fit; the first to cut. */
  deferred: z.array(z.string()),
  committed: z.number().nonnegative(),
  overcommit: z.object({ isOvercommitted: z.boolean(), by: z.number().nonnegative() }),
});
export type SprintPlanPreview = z.infer<typeof SprintPlanPreviewSchema>;

export interface PlanWorkItem {
  ref: string;
  size: number;
}

export interface SprintPlanInput {
  unit: "items" | "points";
  /** Completed amount per past sprint, oldest first. */
  velocityHistory: readonly number[];
  /** Explicit capacity (e.g. people-days adjusted); defaults to average velocity. */
  capacity?: number;
  carryOver: readonly PlanWorkItem[];
  /** Backlog candidates in priority order. */
  candidates: readonly PlanWorkItem[];
  /** How many most-recent sprints average into velocity. Default 3. */
  window?: number;
}

/**
 * Read-only plan preview. Carry-over is committed first; candidates are taken in
 * priority order while they fit the remaining capacity (a too-big item is
 * deferred, smaller later ones may still fit). Overcommit compares carry-over plus
 * every candidate against capacity.
 */
export function previewSprintPlan(input: SprintPlanInput): SprintPlanPreview {
  const window = input.window ?? 3;
  const sample = input.velocityHistory.slice(-window);
  const average = sample.length === 0 ? 0 : sample.reduce((a, b) => a + b, 0) / sample.length;
  const capacity = input.capacity ?? average;
  const carrySize = input.carryOver.reduce((a, b) => a + b.size, 0);

  let free = Math.max(0, capacity - carrySize);
  const proposed: string[] = [];
  const deferred: string[] = [];
  let taken = 0;
  for (const c of input.candidates) {
    if (c.size <= free) {
      proposed.push(c.ref);
      free -= c.size;
      taken += c.size;
    } else {
      deferred.push(c.ref);
    }
  }
  const requested = carrySize + input.candidates.reduce((a, b) => a + b.size, 0);
  const by = Math.max(0, requested - capacity);
  const last = input.velocityHistory[input.velocityHistory.length - 1];

  return {
    unit: input.unit,
    velocity: {
      average: Math.round(average * 100) / 100,
      ...(last !== undefined ? { last } : {}),
      sprintsSampled: sample.length,
    },
    capacity,
    carryOver: { refs: input.carryOver.map((c) => c.ref), size: carrySize },
    proposed,
    deferred,
    committed: carrySize + taken,
    overcommit: { isOvercommitted: by > 0, by },
  };
}
