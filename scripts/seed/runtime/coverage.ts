import { isAiSpendingTool } from "../../../src/infrastructure/tools/ai-spending-tools";
import { type CallRecord, isRecord, type SeedClient } from "./client";

/**
 * Action coverage: every (tool, action) the server publishes must be called at least once by a
 * full seed run, so no action ships without a real-API assertion. The catalogue is what the
 * server lists over MCP (`tools/list`, each compound tool's `action` enum), the same source the
 * e2e action sweep derives it from; the calls are the run's `calls.jsonl`.
 *
 * "Called" means the product answered the call, success or typed refusal: an action that is
 * only ever refused still ran its dispatch, argument validation and error contract.
 *
 * AI-aware: the actions of the server's AI-spending tools (`AI_SPENDING_TOOL_NAMES`, the set the
 * budget gate itself uses) need a model. In a run without one (`SEED_AI=off`) those that were
 * not called are reported as `not covered: ai-off` and do not fail the gate; with a model they
 * must be called like every other action.
 */

/**
 * Actions a seed run cannot call, with the reason. Empty on purpose: an entry here is a
 * decision that the action has no real-API test, so it needs a reason a reviewer accepts.
 * An entry whose action is called anyway, or no longer exists, fails the gate (keeps the list honest).
 */
export const UNCALLABLE: Readonly<Record<string, string>> = {};

export interface CoverageReport {
  /** Actions the server publishes. */
  total: number;
  called: number;
  /** `tool/action` never called and not allow-listed: the gate fails on any. */
  uncalled: string[];
  /** Allow-listed, with their reason. */
  allowed: Array<{ action: string; reason: string }>;
  /** Actions of AI-spending tools that were not called in a run without a model (`ai-off`): reported, never failing. */
  notCovered: Array<{ action: string; reason: string }>;
  /** Allow-list entries that are called after all or name no published action. */
  staleAllowances: string[];
  /** The gate applied (a full run that otherwise passed); otherwise the report is informational. */
  enforced: boolean;
  /** Why the gate did not apply. */
  notEnforced?: string;
}

/** `tool/action` for every action of every tool the server lists. */
export async function listActions(client: SeedClient): Promise<string[]> {
  const actions: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.mcp.listTools(cursor ? { cursor } : undefined);
    for (const tool of page.tools) {
      const properties = tool.inputSchema.properties;
      const action = isRecord(properties) ? properties.action : undefined;
      const names = isRecord(action) ? action.enum : undefined;
      if (!Array.isArray(names)) continue;
      for (const name of names) actions.push(`${tool.name}/${String(name)}`);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return actions;
}

export function computeCoverage(
  published: readonly string[],
  calls: readonly CallRecord[],
  aiOn: boolean,
  allow: Readonly<Record<string, string>> = UNCALLABLE
): Omit<CoverageReport, "enforced" | "notEnforced"> {
  const called = new Set(
    calls.filter((c) => c.errorCode !== "transport").map((c) => `${c.tool}/${c.action}`)
  );
  const known = new Set(published);
  const missing = published.filter((a) => !called.has(a) && !(a in allow));
  const modelBound = aiOn
    ? []
    : missing.filter((a) => isAiSpendingTool(a.slice(0, a.indexOf("/"))));
  const notCovered = modelBound.map((action) => ({ action, reason: "ai-off" }));
  const uncalled = missing.filter((a) => !modelBound.includes(a));
  const allowed = Object.entries(allow)
    .filter(([a]) => known.has(a) && !called.has(a))
    .map(([action, reason]) => ({ action, reason }));
  const staleAllowances = Object.keys(allow).filter((a) => !known.has(a) || called.has(a));
  return {
    total: published.length,
    called: published.filter((a) => called.has(a)).length,
    uncalled,
    allowed,
    notCovered,
    staleAllowances,
  };
}

/** True when the gate has something to fail on. */
export function coverageFails(report: CoverageReport): boolean {
  return report.enforced && (report.uncalled.length > 0 || report.staleAllowances.length > 0);
}
