import { z } from "zod";
import { IssueRefSchema } from "./common";

const MS_PER_HOUR = 3_600_000;

/**
 * Nearest-rank percentile of `values` (p in 0..100): the smallest value with at least p% of
 * the sample at or below it. Never interpolates, so the result is always an observed value.
 */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ------------------------------------------------------------- critical path

export interface PathItem {
  id: string;
  /** Effort in the brief's unit; absent counts as 1 and the id is listed in `unestimated`. */
  estimate?: number;
}

/** `blocker` must finish before `blocked` can. */
export interface BlockedByEdge {
  blocker: string;
  blocked: string;
}

export interface CriticalPathResult {
  /** Blocker first, the last item to finish last. Empty when there are no items outside cycles. */
  path: string[];
  totalEstimate: number;
  /** Each cycle as its member ids; items in a cycle are left out of the path. */
  cycles: string[][];
  unestimated: string[];
}

/**
 * The longest estimate-weighted chain over blocked-by edges. Edges naming an unknown item are
 * ignored. Cycles (strongly connected sets, self-loops included) are reported and excluded,
 * never looped. Ties resolve to the lexicographically smallest chain end for a stable answer.
 */
export function criticalPath(
  items: readonly PathItem[],
  edges: readonly BlockedByEdge[]
): CriticalPathResult {
  const weight = new Map<string, number>();
  const unestimated: string[] = [];
  for (const item of items) {
    if (weight.has(item.id)) continue;
    if (item.estimate === undefined) unestimated.push(item.id);
    weight.set(item.id, item.estimate ?? 1);
  }
  const blockedBy = new Map<string, Set<string>>();
  const blocks = new Map<string, Set<string>>();
  for (const id of weight.keys()) {
    blockedBy.set(id, new Set());
    blocks.set(id, new Set());
  }
  for (const e of edges) {
    if (!weight.has(e.blocker) || !weight.has(e.blocked)) continue;
    blockedBy.get(e.blocked)?.add(e.blocker);
    blocks.get(e.blocker)?.add(e.blocked);
  }

  const cycles = findCycles(blocks);
  const cyclic = new Set(cycles.flat());

  // Kahn over the acyclic remainder: dp[n] = weight(n) + max dp[blocker].
  const indegree = new Map<string, number>();
  for (const id of weight.keys()) {
    if (cyclic.has(id)) continue;
    let n = 0;
    for (const b of blockedBy.get(id) ?? []) if (!cyclic.has(b)) n += 1;
    indegree.set(id, n);
  }
  const queue = [...indegree].filter(([, n]) => n === 0).map(([id]) => id);
  const best = new Map<string, number>();
  const prev = new Map<string, string>();
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i] as string;
    let base = 0;
    let from: string | undefined;
    for (const b of [...(blockedBy.get(id) ?? [])].sort()) {
      const v = best.get(b);
      if (v !== undefined && v > base) {
        base = v;
        from = b;
      }
    }
    best.set(id, base + (weight.get(id) ?? 1));
    if (from !== undefined) prev.set(id, from);
    for (const next of blocks.get(id) ?? []) {
      if (cyclic.has(next)) continue;
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }

  let end: string | undefined;
  for (const [id, v] of [...best].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (end === undefined || v > (best.get(end) ?? 0)) end = id;
  }
  const path: string[] = [];
  for (let cur = end; cur !== undefined; cur = prev.get(cur)) path.unshift(cur);
  return {
    path,
    totalEstimate: end === undefined ? 0 : round2(best.get(end) ?? 0),
    cycles,
    unestimated,
  };
}

/** Tarjan's SCC; returns components of size > 1 and self-loops, members sorted, components ordered. */
function findCycles(graph: Map<string, Set<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) as number, idx.get(w) as number));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const component: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1 || graph.get(v)?.has(v)) cycles.push(component.sort());
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return cycles.sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
}

export const CriticalPathSchema = z.object({
  path: z.array(IssueRefSchema),
  totalEstimate: z.number().nonnegative(),
  unit: z.enum(["items", "points", "days"]),
  /** Days between the path's projected finish and the milestone due date (negative = late). */
  slackDays: z.number().optional(),
  /** Dependency cycles found; their members are not on the path. */
  cycles: z.array(z.array(IssueRefSchema)),
  unestimated: z.array(IssueRefSchema),
});
export type CriticalPath = z.infer<typeof CriticalPathSchema>;

// ------------------------------------------------------- cycle-time percentiles

export interface CycleTimeItem {
  createdAt?: string;
  /** When an agent first took the task. */
  claimedAt?: string;
  /** When work first started; it outlives the claim, so it wins over `claimedAt` for the claimed basis. */
  startedAt?: string;
  closedAt?: string;
}

export type CycleTimeBasis = "created" | "claimed";

export const CycleTimeSchema = z.object({
  basis: z.enum(["created", "claimed"]),
  count: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  p50Hours: z.number().nonnegative().optional(),
  p85Hours: z.number().nonnegative().optional(),
  p95Hours: z.number().nonnegative().optional(),
});
export type CycleTime = z.infer<typeof CycleTimeSchema>;

/**
 * p50/p85/p95 (nearest-rank, hours) of closed-minus-start. `basis: "created"` (default)
 * measures lead time, created to closed; `"claimed"` measures work time, started (else claimed) to closed.
 * One basis per call, never mixed. Items missing either timestamp, or closed before they
 * started, are `skipped`.
 */
export function cycleTimePercentiles(
  items: readonly CycleTimeItem[],
  basis: CycleTimeBasis = "created"
): CycleTime {
  const hours: number[] = [];
  let skipped = 0;
  for (const item of items) {
    const start = Date.parse(
      (basis === "created" ? item.createdAt : (item.startedAt ?? item.claimedAt)) ?? ""
    );
    const end = Date.parse(item.closedAt ?? "");
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
      skipped += 1;
      continue;
    }
    hours.push((end - start) / MS_PER_HOUR);
  }
  const at = (p: number) => {
    const v = percentile(hours, p);
    return v === undefined ? {} : { v: round2(v) };
  };
  return {
    basis,
    count: hours.length,
    skipped,
    ...(at(50).v !== undefined ? { p50Hours: at(50).v } : {}),
    ...(at(85).v !== undefined ? { p85Hours: at(85).v } : {}),
    ...(at(95).v !== undefined ? { p95Hours: at(95).v } : {}),
  };
}

// ------------------------------------------------------------- time in stage

export interface StageItem {
  id: string;
  /** Every status the item entered, from the `Status Entered At` field. */
  transitions: ReadonlyArray<{ status: string; enteredAt: string }>;
}

export const StageStatSchema = z.object({
  status: z.string().min(1),
  count: z.number().int().positive(),
  p50Hours: z.number().nonnegative(),
  p85Hours: z.number().nonnegative(),
});
export type StageStat = z.infer<typeof StageStatSchema>;

export const BottlenecksSchema = z.object({
  stages: z.array(StageStatSchema),
  /** The stage with the highest p85 (ties: higher p50). Absent without data. */
  worstStage: StageStatSchema.optional(),
  /** Share (0..1) of items that entered some status more than once; absent without items. */
  reworkRate: z.number().min(0).max(1).optional(),
});
export type Bottlenecks = z.infer<typeof BottlenecksSchema>;

const DEFAULT_TERMINAL = ["done", "closed"];

/**
 * Per-status p50/p85 dwell time. A stage lasts from its entry to the next entry; the item's
 * current (last) stage runs to `now` unless its status is terminal, which is not a stage.
 */
export function timeInStage(
  items: readonly StageItem[],
  now: Date,
  options: { terminalStatuses?: readonly string[] } = {}
): Bottlenecks {
  const terminal = new Set(
    (options.terminalStatuses ?? DEFAULT_TERMINAL).map((s) => s.toLowerCase())
  );
  const byStatus = new Map<string, number[]>();
  let withTransitions = 0;
  let reworked = 0;
  for (const item of items) {
    const steps = item.transitions
      .map((t) => ({ status: t.status, at: Date.parse(t.enteredAt) }))
      .filter((t) => !Number.isNaN(t.at))
      .sort((a, b) => a.at - b.at);
    if (steps.length === 0) continue;
    withTransitions += 1;
    const statuses = steps.map((s) => s.status);
    if (new Set(statuses).size < statuses.length) reworked += 1;
    steps.forEach((step, i) => {
      const next = steps[i + 1];
      if (next === undefined && terminal.has(step.status.toLowerCase())) return;
      const end = next === undefined ? now.getTime() : next.at;
      const list = byStatus.get(step.status) ?? [];
      list.push(Math.max(0, end - step.at) / MS_PER_HOUR);
      byStatus.set(step.status, list);
    });
  }
  const stages: StageStat[] = [...byStatus]
    .map(([status, hours]) => ({
      status,
      count: hours.length,
      p50Hours: round2(percentile(hours, 50) as number),
      p85Hours: round2(percentile(hours, 85) as number),
    }))
    .sort(
      (a, b) =>
        b.p85Hours - a.p85Hours || b.p50Hours - a.p50Hours || a.status.localeCompare(b.status)
    );
  const worstStage = stages[0];
  return {
    stages,
    ...(worstStage ? { worstStage } : {}),
    ...(withTransitions > 0 ? { reworkRate: reworked / withTransitions } : {}),
  };
}
