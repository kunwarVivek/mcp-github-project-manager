import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type Json, type SeedClient } from "./client";
import { logTo, Manifest, type PolicyFieldRestore, type PolicyValue } from "./context";

const log = logTo("policy");

/**
 * The team ops policy lives on the shared registry branch, so a seed run that turns a knob and is
 * killed before it turns it back leaves the knob for every later run. Three defences share this
 * module:
 *
 * - A journey records what it is about to change in a guard (`guardPolicy`) BEFORE each
 *   `update_policy`: per field the values the seed wrote (`set`) and the value the field held
 *   before (`prior`). Cleanup (end of run, signal, `cleanup --run-id`) puts `prior` back only in a
 *   field that still holds a value the seed set (`restorePolicyFields`), so a change made since
 *   by anyone else is never overwritten.
 * - Preflight replays the guards that earlier runs left unreleased (`replayEarlierGuards`). The
 *   work-loop gates are booleans a team sets too, so only the guard can tell they are the seed's.
 * - Preflight and `sweep` reset what no manifest explains, by the sentinel values only the seed
 *   sets (`seedPolicyOverrides`).
 */

const SHORT_AGE_DAYS = 0.0001;
/** A sliver of a sprint's scope: any item behind the ideal burndown is more than this. */
const SHORT_BEHIND_FRACTION = 0.0001;

/**
 * Team insight thresholds the insight-catalogue journey sets so aged detectors fire on a fresh
 * run (in days, about 9 seconds). No real team sets these, except the three in
 * `PLAUSIBLE_TEAM_VALUES`.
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
  /**
   * GitHub never starts a sprint in the past, so the sprint fixture begins today. Hours into it,
   * with nothing closed, it is behind its ideal burndown by a small fraction of its scope, which
   * the default tolerance (0.1) calls on track.
   */
  sprintBehindOnTrack: SHORT_BEHIND_FRACTION,
  /**
   * Each detector raises at most this many insights (the longest-idle PRs, the oldest items, ...).
   * The scratch repo holds every PR the run's earlier journeys opened, all older than the PR this
   * journey judges, so at the default ten the fixture's PR is cut from `pr_stale`.
   */
  maxInsightsPerType: 250,
  /** A claim older than about a second and without a PR does not progress. */
  claimWithoutProgressMinutes: 0.02,
  /** Pressure fires at or below the whole limit, i.e. always: a scratch token cannot be drained. */
  rateLimitLowFraction: 1,
  backlogStaleDays: SHORT_AGE_DAYS,
} as const;

/**
 * The thresholds in `SHORT_THRESHOLDS` whose value a team may well have chosen for itself. One of
 * them alone says nothing about the seed: `seedPolicyOverrides` resets them only next to another
 * threshold at its value, because the journey sets them all in one `update_policy`.
 */
const PLAUSIBLE_TEAM_VALUES: Record<string, true> = {
  throughputBaselineDays: true,
  throughputMinBaselinePerWeek: true,
  rateLimitLowFraction: true,
  maxInsightsPerType: true,
};

/** Engineers count as stale after this many minutes of silence while the override is in force. */
export const STALE_LIMIT_MINUTES = 0.25;
/** The insight-preventive journey's engineer stale limit (an agent about to go stale). */
export const PREVENTIVE_STALE_LIMIT_MINUTES = 2.8;
/** Every `stale.perRole.engineer` value a seed journey sets. */
export const SEED_ENGINEER_STALE_LIMITS: readonly number[] = [
  STALE_LIMIT_MINUTES,
  PREVENTIVE_STALE_LIMIT_MINUTES,
];

/** The fields of an `update_policy` call that a journey turns and puts back. */
export type PolicyPatch = {
  stale?: { perRole: Record<string, number | null> };
  workLoop?: {
    requireReview?: boolean;
    requireLinkedPr?: boolean;
    reviewerRoleRequired?: boolean;
  };
  insights?: { thresholds: Record<string, number | null> };
};

const STALE_ROLE = "stale.perRole.";
const WORK_LOOP = "workLoop.";
const THRESHOLD = "insights.thresholds.";

/** The object at `keys` in a `system policy` report. */
function section(report: Json, ...keys: string[]): Json {
  let node: unknown = report;
  for (const key of keys) node = isRecord(node) ? node[key] : undefined;
  if (!isRecord(node)) throw new Error(`the system policy report has no ${keys.join(".")}`);
  return node;
}

/**
 * What a `system policy` report holds in one team policy field, named by its `update_policy`
 * path: `stale.perRole.<role>`, `workLoop.<gate>` or `insights.thresholds.<key>`. `null` is no
 * override (the default applies).
 */
export function readPolicyField(report: Json, path: string): PolicyValue {
  if (path.startsWith(STALE_ROLE)) {
    const perRole = section(report, "stale", "insightsAndBriefs", "perRole");
    const limit = perRole[path.slice(STALE_ROLE.length)];
    return typeof limit === "number" ? limit : null;
  }
  if (path.startsWith(WORK_LOOP)) {
    const gate = section(report, "team", "workLoop")[path.slice(WORK_LOOP.length)];
    if (typeof gate !== "boolean") throw new Error(`the system policy report has no ${path}`);
    return gate;
  }
  if (path.startsWith(THRESHOLD)) {
    const key = path.slice(THRESHOLD.length);
    const thresholds = section(report, "team", "insightThresholds");
    const effective = section(thresholds, "effective")[key];
    const overridden = Array.isArray(thresholds.overridden) && thresholds.overridden.includes(key);
    return overridden && typeof effective === "number" ? effective : null;
  }
  throw new Error(
    `"${path}" is not a team policy field the seed guards (${STALE_ROLE}<role>, ${WORK_LOOP}<gate>, ${THRESHOLD}<key>)`
  );
}

/** The `update_policy` arguments that clear seed-made overrides, or undefined when there are none. */
export interface PolicyReset {
  args: Record<string, unknown>;
  /** What is being reset, for logs and the sweep row. */
  described: string[];
}

/**
 * Seed-made overrides in a `system policy` report: team insight thresholds overridden to the
 * values this seed sets, and an engineer stale limit equal to one a seed journey sets. A value
 * the team chose itself (anything else) is never reported, and neither is a threshold a team may
 * have chosen (`PLAUSIBLE_TEAM_VALUES`) without another seed threshold beside it.
 */
export function seedPolicyOverrides(report: Json): PolicyReset | undefined {
  const matched: Array<[key: string, sentinel: number]> = [];
  for (const [key, sentinel] of Object.entries(SHORT_THRESHOLDS)) {
    if (readPolicyField(report, `${THRESHOLD}${key}`) === sentinel) matched.push([key, sentinel]);
  }
  const args: Record<string, unknown> = { action: "update_policy" };
  const described: string[] = [];
  if (matched.some(([key]) => !PLAUSIBLE_TEAM_VALUES[key])) {
    args.insights = { thresholds: Object.fromEntries(matched.map(([key]) => [key, null])) };
    for (const [key, sentinel] of matched) described.push(`${THRESHOLD}${key}=${sentinel}`);
  }
  const engineer = readPolicyField(report, `${STALE_ROLE}engineer`);
  if (typeof engineer === "number" && SEED_ENGINEER_STALE_LIMITS.includes(engineer)) {
    args.stale = { perRole: { engineer: null } };
    described.push(`${STALE_ROLE}engineer=${engineer}`);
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

/** The leaves of a policy patch by dotted path: `{ workLoop: { requireReview: true } }` is `["workLoop.requireReview", true]`. */
function leaves(patch: Json, prefix = ""): Array<[string, PolicyValue]> {
  return Object.entries(patch).flatMap(
    ([key, value]): Array<[string, PolicyValue]> =>
      isRecord(value)
        ? leaves(value, `${prefix}${key}.`)
        : [[`${prefix}${key}`, value as PolicyValue]]
  );
}

/** The `update_policy` arguments that set each dotted path to its value. */
function nest(entries: Array<[string, PolicyValue]>): Json {
  const args: Json = { action: "update_policy" };
  for (const [path, value] of entries) {
    const keys = path.split(".");
    const field = keys.pop() ?? path;
    let node = args;
    for (const key of keys) {
      node[key] ??= {};
      node = node[key] as Json;
    }
    node[field] = value;
  }
  return args;
}

export interface PolicyRestoreResult {
  /** Fields put back to their prior value. */
  restored: string[];
  /** Fields that hold neither a value the seed set nor their prior value: changed since, left as they are. */
  left: string[];
}

/**
 * Puts the policy fields of a guard back. Reads the policy once and writes `prior` only into a
 * field that still holds a value the seed set (a field already at `prior` needs nothing), in a
 * single `update_policy`. A field that holds anything else was changed since the seed wrote it;
 * it stays as it is. Makes no call for a guard that recorded no field.
 */
export async function restorePolicyFields(
  client: SeedClient,
  fields: Record<string, PolicyFieldRestore>
): Promise<PolicyRestoreResult> {
  const result: PolicyRestoreResult = { restored: [], left: [] };
  if (Object.keys(fields).length === 0) return result;
  const { data } = await client.call("system", { action: "policy" });
  if (!isRecord(data)) throw new Error("system policy answered no report");
  const put: Array<[string, PolicyValue]> = [];
  for (const [path, { set, prior }] of Object.entries(fields)) {
    const current = readPolicyField(data, path);
    if (current === prior) continue;
    if (set.includes(current)) {
      put.push([path, prior]);
      result.restored.push(path);
    } else {
      result.left.push(path);
    }
  }
  if (put.length > 0) await client.call("system", nest(put));
  return result;
}

export interface PolicyGuard {
  /**
   * Call BEFORE the `update_policy` that sends `patch`: the manifest then knows what to put back
   * even if the run is killed between the two. Re-arms a guard that `restore` marked done.
   */
  record(patch: PolicyPatch): void;
  /**
   * Puts the fields recorded so far back (see `restorePolicyFields`) and marks the guard done.
   * True once the policy holds what it should; false when the calls failed (logged): the guard
   * stays armed and cleanup retries. Never throws.
   */
  restore(client: SeedClient): Promise<boolean>;
}

/**
 * Opens the guard of a journey over the team policy: a `team-policy` entity in the manifest, whose
 * way out is `policyRestore`. `report` is the `system policy` report read just before: the
 * source of every field's `prior`. Open it before the journey's first policy write.
 */
export function guardPolicy(manifest: Manifest, journey: string, report: Json): PolicyGuard {
  const fields: Record<string, PolicyFieldRestore> = {};
  const entity = manifest.record({
    domain: journey,
    kind: "team-policy",
    id: journey,
    policyRestore: fields,
  });
  return {
    record(patch) {
      for (const [path, value] of leaves(patch)) {
        fields[path] ??= { set: [], prior: readPolicyField(report, path) };
        const { set } = fields[path];
        if (!set.includes(value)) set.push(value);
      }
      entity.cleanedAt = undefined;
      manifest.save();
    },
    async restore(client) {
      try {
        const { left } = await restorePolicyFields(client, fields);
        if (left.length > 0) {
          log(`${journey}: left alone, changed since the seed set it: ${left.join(", ")}`);
        }
        entity.cleanedAt = new Date().toISOString();
        manifest.save();
        return true;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        log(`${journey}: could not put the team policy back, cleanup retries: ${text}`);
        return false;
      }
    },
  };
}

/**
 * Replays the guards that earlier runs against the same repository left unreleased (a killed
 * run's journey never put its policy back), newest run first, with the field-wise rule of
 * `restorePolicyFields`; each replayed guard is marked done in its own manifest. A failed call
 * throws: the policy is a shared state, so a run must not start over a guard it could not settle.
 * Returns one description per replayed guard.
 */
export async function replayEarlierGuards(
  client: SeedClient,
  runsDir: string,
  current: { runId: string; owner: string; repo: string }
): Promise<string[]> {
  const replayed: string[] = [];
  const earlier = readdirSync(runsDir)
    .filter((id) => id !== current.runId && existsSync(join(runsDir, id, "manifest.json")))
    .sort()
    .reverse();
  for (const id of earlier) {
    const manifest = Manifest.load(join(runsDir, id));
    if (manifest.owner !== current.owner || manifest.repo !== current.repo) continue;
    for (const entity of [...manifest.entities].reverse()) {
      if (!entity.policyRestore || entity.cleanedAt) continue;
      const { restored, left } = await restorePolicyFields(client, entity.policyRestore);
      entity.cleanedAt = new Date().toISOString();
      manifest.save();
      const put = restored.length > 0 ? `put back ${restored.join(", ")}` : "nothing to put back";
      const kept = left.length > 0 ? `, left ${left.join(", ")} (changed since)` : "";
      replayed.push(`${id} ${entity.id}: ${put}${kept}`);
    }
  }
  return replayed;
}
