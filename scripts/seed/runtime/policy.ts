import { isRecord, type Json, type SeedClient } from "./client";
import type { Manifest, ManifestEntity } from "./context";

/**
 * The team ops policy lives on the shared registry branch, so a seed run that turns a knob and is
 * killed before it turns it back leaves the knob for every later run. Two defences share this
 * module: a journey writes the prior values into the manifest as a cleanup spec BEFORE it
 * changes the policy (`guardPolicy`), and preflight and `sweep` find and reset what a run left
 * (`seedPolicyOverrides`), by the sentinel values only the seed sets.
 */

const SHORT_AGE_DAYS = 0.0001;

/**
 * Team insight thresholds the insight-catalogue journey sets so aged detectors fire on a fresh
 * run (in days, about 9 seconds). No real team sets these.
 */
export const SHORT_THRESHOLDS = {
  stalledItemDays: SHORT_AGE_DAYS,
  prdUnplannedDays: SHORT_AGE_DAYS,
  unownedReadyMaxAgeDays: SHORT_AGE_DAYS,
  /** An in-progress item minutes old is an outlier against samples closed within seconds. */
  cycleTimeMinAgeDays: SHORT_AGE_DAYS,
  /**
   * Nothing closed in the last 9 seconds against items closed earlier today: a throughput drop.
   * The baseline window is one day and needs one item a week (the seed closes six).
   */
  throughputRecentDays: SHORT_AGE_DAYS,
  throughputBaselineDays: 1,
  throughputMinBaselinePerWeek: 1,
  prStaleDays: SHORT_AGE_DAYS,
  /** A claim older than about a second and without a PR does not progress. */
  claimWithoutProgressMinutes: 0.02,
  /** Pressure fires at or below the whole limit, i.e. always: a scratch token cannot be drained. */
  rateLimitLowFraction: 1,
  backlogStaleDays: SHORT_AGE_DAYS,
} as const;

/** Engineers count as stale after this many minutes of silence while the override is in force. */
export const STALE_LIMIT_MINUTES = 0.25;
/** The insight-preventive journey's engineer stale limit (an agent about to go stale). */
export const PREVENTIVE_STALE_LIMIT_MINUTES = 2.8;
/** Every `stale.perRole.engineer` value a seed journey sets. */
export const SEED_ENGINEER_STALE_LIMITS: readonly number[] = [
  STALE_LIMIT_MINUTES,
  PREVENTIVE_STALE_LIMIT_MINUTES,
];

/** The `update_policy` arguments that clear seed-made overrides, or undefined when there are none. */
export interface PolicyReset {
  args: Record<string, unknown>;
  /** What is being reset, for logs and the sweep row. */
  described: string[];
}

/**
 * Seed-made overrides in a `system policy` report: a team insight threshold overridden to the
 * value this seed sets, or an engineer stale limit equal to one a seed journey sets. A value the
 * team chose itself (anything else) is never reported.
 */
export function seedPolicyOverrides(report: Json): PolicyReset | undefined {
  const team = isRecord(report.team) ? report.team : {};
  const thresholds = isRecord(team.insightThresholds) ? team.insightThresholds : {};
  const effective = isRecord(thresholds.effective) ? thresholds.effective : {};
  const overridden = Array.isArray(thresholds.overridden) ? thresholds.overridden : [];
  const described: string[] = [];
  const resetThresholds: Record<string, null> = {};
  for (const [key, sentinel] of Object.entries(SHORT_THRESHOLDS)) {
    if (overridden.includes(key) && effective[key] === sentinel) {
      resetThresholds[key] = null;
      described.push(`insights.thresholds.${key}=${sentinel}`);
    }
  }
  const stale = isRecord(report.stale) ? report.stale : {};
  const briefs = isRecord(stale.insightsAndBriefs) ? stale.insightsAndBriefs : {};
  const perRole = isRecord(briefs.perRole) ? briefs.perRole : {};
  const engineer = perRole.engineer;

  const args: Record<string, unknown> = { action: "update_policy" };
  if (Object.keys(resetThresholds).length > 0) args.insights = { thresholds: resetThresholds };
  if (typeof engineer === "number" && SEED_ENGINEER_STALE_LIMITS.includes(engineer)) {
    args.stale = { perRole: { engineer: null } };
    described.push(`stale.perRole.engineer=${engineer}`);
  }
  return described.length === 0 ? undefined : { args, described };
}

/** Reads the effective team policy and clears seed-made overrides. Returns what it reset. */
export async function resetSeedPolicyOverrides(client: SeedClient): Promise<string[]> {
  const { data } = await client.call("system", { action: "policy" });
  const reset = isRecord(data) ? seedPolicyOverrides(data) : undefined;
  if (!reset) return [];
  await client.call("system", reset.args);
  return reset.described;
}

export interface PolicyGuard {
  /** The journey put the policy back itself: cleanup must not restore it a second time. */
  release(): void;
}

/**
 * Write-ahead record of a policy restore. Call BEFORE the first `update_policy`, with the
 * `update_policy` fields that put the prior values back. `cleanup` (end of run, signal,
 * `cleanup --run-id` after a kill) replays it unless `release` marked it done.
 */
export function guardPolicy(
  manifest: Manifest,
  journey: string,
  restore: Record<string, unknown>
): PolicyGuard {
  const entity: ManifestEntity = manifest.record({
    domain: journey,
    kind: "team-policy",
    id: journey,
    cleanup: { tool: "system", args: { action: "update_policy", ...restore } },
  });
  return {
    release() {
      entity.cleanedAt = new Date().toISOString();
      manifest.save();
    },
  };
}
