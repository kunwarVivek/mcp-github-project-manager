import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { replayCleanup } from "../../../../scripts/seed/runtime/cleanup";
import type { SeedClient } from "../../../../scripts/seed/runtime/client";
import { Manifest } from "../../../../scripts/seed/runtime/context";
import {
  guardPolicy,
  PREVENTIVE_STALE_LIMIT_MINUTES,
  resetSeedPolicyOverrides,
  SHORT_THRESHOLDS,
  STALE_LIMIT_MINUTES,
  seedPolicyOverrides,
} from "../../../../scripts/seed/runtime/policy";
import { sweep } from "../../../../scripts/seed/runtime/sweep";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function manifest(): Manifest {
  const dir = mkdtempSync(join(tmpdir(), "seed-policy-"));
  dirs.push(dir);
  return Manifest.create(dir, { runId: "20260101-000000", tier: "full", owner: "o", repo: "r" });
}

type Call = { tool: string; args: Record<string, unknown> };

/** A client whose `system policy` answers `policy` and that records every call. */
function fakeClient(policy: Record<string, unknown>, calls: Call[] = []): SeedClient {
  const client = {
    scoped: () => client,
    call: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      if (args.action === "policy") return { data: policy };
      if (tool === "system" && args.action === "update_policy") return { data: { ok: true } };
      return { data: { items: [], pageInfo: { hasMore: false } } };
    },
  };
  return client as unknown as SeedClient;
}

function policyReport(opts: {
  overridden?: Record<string, number>;
  engineer?: number;
}): Record<string, unknown> {
  const overridden = opts.overridden ?? {};
  return {
    team: {
      insightThresholds: {
        effective: { ...SHORT_THRESHOLDS, ...overridden },
        overridden: Object.keys(overridden),
      },
    },
    stale: {
      insightsAndBriefs: {
        perRole: opts.engineer === undefined ? {} : { engineer: opts.engineer },
      },
    },
  };
}

const updates = (calls: Call[]) => calls.filter((c) => c.args.action === "update_policy");

describe("seed policy overrides: cleanup of a guarded journey", () => {
  it("restores the prior values from the manifest after a kill, and exactly once", async () => {
    const m = manifest();
    guardPolicy(m, "insight-catalogue", {
      insights: { thresholds: { stalledItemDays: 3, prStaleDays: null } },
      stale: { perRole: { engineer: null } },
    });

    const calls: Call[] = [];
    // A second process replays the on-disk manifest, as `cleanup --run-id` does after a kill.
    const reloaded = Manifest.load(join(dirs[0] as string));
    const first = await replayCleanup(fakeClient({}, calls), reloaded);
    expect(first.failed).toEqual([]);
    expect(updates(calls)).toEqual([
      {
        tool: "system",
        args: {
          action: "update_policy",
          insights: { thresholds: { stalledItemDays: 3, prStaleDays: null } },
          stale: { perRole: { engineer: null } },
        },
      },
    ]);

    await replayCleanup(fakeClient({}, calls), reloaded);
    expect(updates(calls)).toHaveLength(1);
  });

  it("does not restore when the journey already put the policy back", async () => {
    const m = manifest();
    const guard = guardPolicy(m, "ops-policy", { stale: { perRole: { engineer: null } } });
    guard.release();

    const calls: Call[] = [];
    await replayCleanup(fakeClient({}, calls), Manifest.load(join(dirs[0] as string)));
    expect(updates(calls)).toEqual([]);
  });

  it("replays newest first so the oldest guard leaves the original values in force", async () => {
    const m = manifest();
    guardPolicy(m, "a", { stale: { perRole: { engineer: 7 } } });
    guardPolicy(m, "b", { stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });

    const calls: Call[] = [];
    await replayCleanup(fakeClient({}, calls), m);
    expect(updates(calls).map((c) => c.args.stale)).toEqual([
      { perRole: { engineer: STALE_LIMIT_MINUTES } },
      { perRole: { engineer: 7 } },
    ]);
  });
});

describe("seedPolicyOverrides", () => {
  it("finds nothing on a clean policy", () => {
    expect(seedPolicyOverrides(policyReport({}))).toBeUndefined();
  });

  it("resets the sentinel thresholds and engineer limits, and only those", () => {
    const reset = seedPolicyOverrides(
      policyReport({
        overridden: {
          throughputRecentDays: SHORT_THRESHOLDS.throughputRecentDays,
          // A team's own choice on a seed-touched key: not a sentinel value.
          stalledItemDays: 14,
        },
        engineer: PREVENTIVE_STALE_LIMIT_MINUTES,
      })
    );
    expect(reset?.args).toEqual({
      action: "update_policy",
      insights: { thresholds: { throughputRecentDays: null } },
      stale: { perRole: { engineer: null } },
    });
  });

  it("leaves a real team engineer limit and a non-overridden default alone", () => {
    // Defaults that equal a sentinel (effective throughputBaselineDays 1) are not overrides.
    expect(seedPolicyOverrides(policyReport({ engineer: 30 }))).toBeUndefined();
  });

  it("preflight sends the reset only when there is something to reset", async () => {
    const calls: Call[] = [];
    expect(await resetSeedPolicyOverrides(fakeClient(policyReport({}), calls))).toEqual([]);
    expect(updates(calls)).toEqual([]);

    const dirty = policyReport({ engineer: STALE_LIMIT_MINUTES });
    expect(await resetSeedPolicyOverrides(fakeClient(dirty, calls))).toEqual([
      `stale.perRole.engineer=${STALE_LIMIT_MINUTES}`,
    ]);
    expect(updates(calls)).toHaveLength(1);
  });
});

describe("sweep", () => {
  it("lists the seed-made policy override as a leftover and resets it with apply", async () => {
    const calls: Call[] = [];
    const client = fakeClient(policyReport({ engineer: STALE_LIMIT_MINUTES }), calls);
    const dry = await sweep(client, { owner: "o", repo: "r", olderThanMs: 0, apply: false });
    expect(dry.found.map((f) => f.kind)).toEqual(["policy"]);
    expect(updates(calls)).toEqual([]);

    const applied = await sweep(client, { owner: "o", repo: "r", olderThanMs: 0, apply: true });
    expect(applied.failed).toBe(0);
    expect(updates(calls)).toHaveLength(1);
  });
});
