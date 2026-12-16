import { z } from "zod";
import { isoDateTime } from "./common";

export const SetupCapabilitySchema = z.enum([
  "worker_loop",
  "review_gate",
  "ai_planning",
  "events",
  "dashboard",
  "remote_mcp",
]);
export type SetupCapability = z.infer<typeof SetupCapabilitySchema>;

export const SetupStatusSchema = z.enum(["ready", "degraded", "unavailable"]);
export type SetupStatus = z.infer<typeof SetupStatusSchema>;

export const SetupReadinessSchema = z.object({
  capabilities: z.array(
    z.object({
      capability: SetupCapabilitySchema,
      status: SetupStatusSchema,
      /** Doctor finding ids that explain a non-ready status. */
      findingIds: z.array(z.string().min(1)),
      fix: z.string().min(1).optional(),
    })
  ),
});
export type SetupReadiness = z.infer<typeof SetupReadinessSchema>;

const SETUP_ORDER: Record<SetupStatus, number> = { unavailable: 0, degraded: 1, ready: 2 };

/** Broken capabilities first. A ready capability carries no findings or fix. */
export function buildSetupReadiness(capabilities: SetupReadiness["capabilities"]): SetupReadiness {
  return {
    capabilities: capabilities
      .map((c) =>
        c.status === "ready" ? { capability: c.capability, status: c.status, findingIds: [] } : c
      )
      .sort((a, b) => SETUP_ORDER[a.status] - SETUP_ORDER[b.status]),
  };
}

// -------------------------------------------------------------------- audit

const CountSchema = z.object({ key: z.string().min(1), count: z.number().int().positive() });
export type AuditCount = z.infer<typeof CountSchema>;

export const AuditSummarySchema = z.object({
  window: z.object({ from: isoDateTime, to: isoDateTime }),
  total: z.number().int().nonnegative(),
  byActor: z.array(CountSchema),
  byTool: z.array(CountSchema),
  /** Most frequent refusals, by `tool.action: code`. */
  refusals: z.array(CountSchema),
  /** Most frequent errors, by `tool.action: code`. */
  errors: z.array(CountSchema),
});
export type AuditSummary = z.infer<typeof AuditSummarySchema>;

export interface AuditRecord {
  actor: string;
  tool: string;
  action?: string;
  outcome: "ok" | "refused" | "error";
  code?: string;
}

const TOP = 5;

function top(counts: Map<string, number>, limit: number): AuditCount[] {
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

/** Tallies audit records; actors and tools are listed in full, refusals and errors capped to the top five. */
export function buildAuditSummary(
  records: readonly AuditRecord[],
  window: AuditSummary["window"]
): AuditSummary {
  const byActor = new Map<string, number>();
  const byTool = new Map<string, number>();
  const refusals = new Map<string, number>();
  const errors = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of records) {
    bump(byActor, r.actor);
    bump(byTool, r.tool);
    const label = `${r.tool}${r.action ? `.${r.action}` : ""}: ${r.code ?? "unspecified"}`;
    if (r.outcome === "refused") bump(refusals, label);
    else if (r.outcome === "error") bump(errors, label);
  }
  return {
    window,
    total: records.length,
    byActor: top(byActor, byActor.size),
    byTool: top(byTool, byTool.size),
    refusals: top(refusals, TOP),
    errors: top(errors, TOP),
  };
}
