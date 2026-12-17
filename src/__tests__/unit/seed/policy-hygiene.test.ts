import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { journey as insightCatalogue } from "../../../../scripts/seed/journeys/insight-catalogue";
import { setPolicy } from "../../../../scripts/seed/journeys/support";
import { replayCleanup } from "../../../../scripts/seed/runtime/cleanup";
import {
  type Json,
  type RawReply,
  type SeedClient,
  SeedToolError,
} from "../../../../scripts/seed/runtime/client";
import { Manifest, type SeedContext } from "../../../../scripts/seed/runtime/context";
import { runJourney } from "../../../../scripts/seed/runtime/journey";
import {
  guardPolicy,
  type PolicyPatch,
  PREVENTIVE_STALE_LIMIT_MINUTES,
  replayEarlierGuards,
  resetSeedPolicyOverrides,
  SHORT_THRESHOLDS,
  STALE_LIMIT_MINUTES,
  seedPolicyOverrides,
} from "../../../../scripts/seed/runtime/policy";
import { sweep } from "../../../../scripts/seed/runtime/sweep";
import {
  applyOpsPolicyPatch,
  DEFAULT_ACTION_POLICY,
  defaultOpsPolicyDocument,
  type OpsPolicyDocument,
  OpsPolicyPatchSchema,
} from "../../../domain/policy";
import { describePolicy } from "../../../services/ops/policy-report";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seed-policy-"));
  dirs.push(dir);
  return dir;
}

const TARGET = { owner: "o", repo: "r" };

/** A run's manifest in `dir` (default: a fresh directory), against the target repository. */
function manifest(dir = tempDir(), runId = "20260101-000000", target = TARGET): Manifest {
  return Manifest.create(dir, { runId, tier: "full", ...target });
}

type Call = { tool: string; args: Record<string, unknown> };

/**
 * The team policy as a server keeps it. `system policy` reports the stored document through the
 * product's own `describePolicy`; `update_policy` applies the patch through the product's own
 * strict schema and `applyOpsPolicyPatch`: the tests assert the policy that would be in force.
 */
class FakeRegistry {
  doc: OpsPolicyDocument = defaultOpsPolicyDocument(new Date(0));
  readonly calls: Call[] = [];
  /** An action that answers this error code instead of working. */
  refuse: Partial<Record<"policy" | "update_policy", string>> = {};
  /** Runs when an `update_policy` arrives, before it is applied. */
  onUpdate: (() => void) | undefined;

  report(): Json {
    const report = describePolicy({
      actionPolicy: DEFAULT_ACTION_POLICY,
      reclaimEnabled: false,
      auditEnabled: false,
      opsPolicy: this.doc,
    });
    return structuredClone(report) as unknown as Json;
  }

  /** A change made outside the seed: a team member editing the policy. */
  change(patch: Record<string, unknown>): void {
    this.doc = applyOpsPolicyPatch(this.doc, OpsPolicyPatchSchema.parse(patch), new Date(1));
  }

  updates(): Call[] {
    return this.calls.filter((c) => c.args.action === "update_policy");
  }

  client(): SeedClient {
    const reply = (action: string, body: unknown, code?: string): RawReply => ({
      tool: "system",
      action,
      isError: code !== undefined,
      ...(code === undefined ? {} : { code }),
      message: code === undefined ? "" : `refused: ${code}`,
      body,
      ms: 0,
    });
    const fake = {
      scoped: () => fake,
      invoke: async (tool: string, args: Record<string, unknown>): Promise<RawReply> => {
        this.calls.push({ tool, args });
        const action = String(args.action);
        if (tool === "system" && action === "policy") {
          const code = this.refuse.policy;
          return reply(action, code === undefined ? this.report() : undefined, code);
        }
        if (tool === "system" && action === "update_policy") {
          this.onUpdate?.();
          const code = this.refuse.update_policy;
          if (code !== undefined) {
            return reply(action, { ok: false, code, data: {}, nextActions: [] }, code);
          }
          const { action: _action, ...patch } = args;
          this.doc = applyOpsPolicyPatch(this.doc, OpsPolicyPatchSchema.parse(patch), new Date());
          return reply(action, { ok: true, data: this.report(), nextActions: [] });
        }
        return reply(action, { items: [], pageInfo: { hasMore: false } });
      },
      call: async (tool: string, args: Record<string, unknown>) => {
        const answer = await fake.invoke(tool, args);
        if (answer.isError) {
          throw new SeedToolError({
            tool,
            action: answer.action,
            code: answer.code ?? "unknown",
            message: answer.message,
            body: answer.body,
          });
        }
        return { tool, action: answer.action, ms: answer.ms, data: answer.body };
      },
    };
    return fake as unknown as SeedClient;
  }

  /** What a journey's helpers need of its context: the client. */
  ctx(): SeedContext {
    return { client: this.client() } as unknown as SeedContext;
  }
}

/** A journey's guard over `registry` in `m`, and its write path (`setPolicy`, as journeys write). */
function journeyGuard(registry: FakeRegistry, m: Manifest, name = "insight-catalogue") {
  const guard = guardPolicy(m, name, registry.report());
  const write = (patch: PolicyPatch) => setPolicy(registry.ctx(), guard, patch);
  return { guard, write };
}

const entityOf = (dir: string, index = 0) => Manifest.load(dir).entities[index];

describe("team policy guard: cleanup", () => {
  it("puts back what the seed set from the manifest after a kill, and only once", async () => {
    const registry = new FakeRegistry();
    // The team's own value of a key the seed turns, in force before the run.
    registry.change({ insights: { thresholds: { stalledItemDays: 3 } } });
    const dir = tempDir();
    const { write } = journeyGuard(registry, manifest(dir));
    await write({ insights: { thresholds: { ...SHORT_THRESHOLDS } } });
    await write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    expect(registry.doc.insights.thresholds.stalledItemDays).toBe(SHORT_THRESHOLDS.stalledItemDays);

    // The run is killed here. A second process replays the manifest on disk, as `cleanup --run-id`.
    const first = await replayCleanup(registry.client(), Manifest.load(dir));
    expect(first.failed).toEqual([]);
    expect(registry.doc.insights.thresholds).toEqual({ stalledItemDays: 3 });
    expect(registry.doc.stale.perRole).toEqual({});

    const writes = registry.updates().length;
    await replayCleanup(registry.client(), Manifest.load(dir));
    expect(registry.updates()).toHaveLength(writes);
  });

  it("leaves a field changed since the seed set it, and puts back the others", async () => {
    const registry = new FakeRegistry();
    const dir = tempDir();
    const { write } = journeyGuard(registry, manifest(dir), "ops-policy");
    await write({
      stale: { perRole: { engineer: STALE_LIMIT_MINUTES } },
      workLoop: { requireReview: false },
    });
    // After the seed's write and before the cleanup a team member sets its own engineer limit.
    registry.change({ stale: { perRole: { engineer: 45 } } });

    const summary = await replayCleanup(registry.client(), Manifest.load(dir));
    expect(summary.failed).toEqual([]);
    expect(registry.doc.stale.perRole).toEqual({ engineer: 45 });
    expect(registry.doc.workLoop.requireReview).toBe(true);
    const restores = registry.updates();
    expect(restores[restores.length - 1]?.args).toEqual({
      action: "update_policy",
      workLoop: { requireReview: true },
    });
  });

  it("makes no write when nothing the seed set is in force, and no call for an idle guard", async () => {
    const registry = new FakeRegistry();
    const m = manifest();
    journeyGuard(registry, m, "ops-policy");
    // Killed between the record and the call: the write never landed.
    journeyGuard(registry, m, "review-gate").guard.record({
      workLoop: { reviewerRoleRequired: true },
    });

    const summary = await replayCleanup(registry.client(), m);
    expect(summary.failed).toEqual([]);
    expect(registry.calls.map((c) => c.args.action)).toEqual(["policy"]);
  });

  it("puts back a value that was written when the next write was only recorded", async () => {
    const registry = new FakeRegistry();
    const dir = tempDir();
    const { guard, write } = journeyGuard(registry, manifest(dir), "insight-preventive");
    await write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    // The next write is recorded, then the run is killed before it is sent.
    guard.record({ stale: { perRole: { engineer: PREVENTIVE_STALE_LIMIT_MINUTES } } });
    expect(registry.doc.stale.perRole).toEqual({ engineer: STALE_LIMIT_MINUTES });

    await replayCleanup(registry.client(), Manifest.load(dir));
    expect(registry.doc.stale.perRole).toEqual({});
  });

  it("replays newest first so the oldest guard leaves the original values in force", async () => {
    const registry = new FakeRegistry();
    const m = manifest();
    const first = journeyGuard(registry, m, "a");
    await first.write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    // A later guard opens over the value the first one left.
    const second = journeyGuard(registry, m, "b");
    await second.write({ stale: { perRole: { engineer: PREVENTIVE_STALE_LIMIT_MINUTES } } });

    await replayCleanup(registry.client(), m);
    expect(registry.doc.stale.perRole).toEqual({});
  });
});

describe("team policy guard: the journey's own side", () => {
  it("records a field in the manifest before the update_policy that writes it is sent", async () => {
    const registry = new FakeRegistry();
    const dir = tempDir();
    const { write } = journeyGuard(registry, manifest(dir));
    let recordedWhenSent: unknown;
    registry.onUpdate = () => {
      recordedWhenSent = entityOf(dir)?.policyRestore;
    };

    await write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    expect(recordedWhenSent).toEqual({
      "stale.perRole.engineer": { set: [STALE_LIMIT_MINUTES], prior: null },
    });
  });

  it("puts the stale limit back when the thresholds were never written", async () => {
    // insight-catalogue: its thresholds step failed, its agent_stale row wrote the limit anyway.
    const registry = new FakeRegistry();
    registry.change({
      insights: { thresholds: { stalledItemDays: 3 } },
      stale: { perRole: { engineer: 40 } },
    });
    const { guard, write } = journeyGuard(registry, manifest());
    await write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });

    expect(await guard.restore(registry.client())).toBe(true);
    expect(registry.doc.stale.perRole).toEqual({ engineer: 40 });
    expect(registry.doc.insights.thresholds).toEqual({ stalledItemDays: 3 });
  });

  it("settles the guard on restore, and arms it again when the journey writes again", async () => {
    const registry = new FakeRegistry();
    const dir = tempDir();
    const { guard, write } = journeyGuard(registry, manifest(dir), "crash-resume");
    await write({ workLoop: { requireReview: false } });

    expect(await guard.restore(registry.client())).toBe(true);
    expect(registry.doc.workLoop.requireReview).toBe(true);
    expect(entityOf(dir)?.cleanedAt).toBeDefined();
    const before = registry.calls.length;
    await replayCleanup(registry.client(), Manifest.load(dir));
    expect(registry.calls).toHaveLength(before);

    guard.record({ workLoop: { requireReview: false } });
    expect(entityOf(dir)?.cleanedAt).toBeUndefined();
  });

  it("answers false and stays armed when the put-back fails, so cleanup retries it", async () => {
    const registry = new FakeRegistry();
    const dir = tempDir();
    const { guard, write } = journeyGuard(registry, manifest(dir));
    await write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });

    registry.refuse.update_policy = "POLICY_DENIED";
    expect(await guard.restore(registry.client())).toBe(false);
    expect(entityOf(dir)?.cleanedAt).toBeUndefined();
    expect(registry.doc.stale.perRole).toEqual({ engineer: STALE_LIMIT_MINUTES });

    registry.refuse.update_policy = undefined;
    await replayCleanup(registry.client(), Manifest.load(dir));
    expect(registry.doc.stale.perRole).toEqual({});
  });

  it("insight-catalogue writes nothing when the policy it must guard cannot be read", async () => {
    const registry = new FakeRegistry();
    registry.refuse.policy = "UNAVAILABLE";
    const m = manifest();
    const ctx = {
      runId: m.runId,
      tier: "full",
      ...TARGET,
      client: registry.client(),
      manifest: m,
      log: () => undefined,
      artifactsDir: tempDir(),
      // No readable rate-limit signal: the journey runs unguarded by the budget.
      budget: {
        guard: async () => {
          throw new Error("no rate-limit signal");
        },
      },
      shared: new Map<string, unknown>([
        ["project.id", "PVT_x"],
        ["slip.overdue", {}],
        ["slip.tight", {}],
      ]),
    } as unknown as SeedContext;
    const domains = new Set(insightCatalogue.needsDomains);

    const result = await runJourney(ctx, insightCatalogue, {
      succeededDomains: domains,
      selectedDomains: domains,
    });
    expect(result.steps.map((s) => s.status)).toEqual(["failed"]);
    expect(registry.calls).toEqual([{ tool: "system", args: { action: "policy" } }]);
    expect(m.entities).toEqual([]);
  });
});

describe("replayEarlierGuards (preflight)", () => {
  /** A run directory under `root` with a manifest against `target`. */
  const run = (root: string, runId: string, target = TARGET) =>
    manifest(join(root, runId), runId, target);
  const current = { runId: "20260105-000000", ...TARGET };

  it("puts back the gate a killed run left, which no sentinel finds, and marks it cleaned there", async () => {
    const registry = new FakeRegistry();
    const root = tempDir();
    const { write } = journeyGuard(registry, run(root, "20260101-000000"), "review-gate");
    await write({ workLoop: { reviewerRoleRequired: true } });
    expect(seedPolicyOverrides(registry.report())).toBeUndefined();

    const replayed = await replayEarlierGuards(registry.client(), root, current);
    expect(registry.doc.workLoop.reviewerRoleRequired).toBe(false);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toContain("20260101-000000 review-gate");
    expect(entityOf(join(root, "20260101-000000"))?.cleanedAt).toBeDefined();

    const writes = registry.updates().length;
    expect(await replayEarlierGuards(registry.client(), root, current)).toEqual([]);
    expect(registry.updates()).toHaveLength(writes);
  });

  it("settles a chain of killed runs newest first, ending on the original value", async () => {
    const registry = new FakeRegistry();
    const root = tempDir();
    const oldest = journeyGuard(registry, run(root, "20260101-000000"), "insight-catalogue");
    await oldest.write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    // A later run opened its guard over the limit the first one left in force.
    const newest = journeyGuard(registry, run(root, "20260102-000000"), "insight-preventive");
    await newest.write({ stale: { perRole: { engineer: PREVENTIVE_STALE_LIMIT_MINUTES } } });

    const replayed = await replayEarlierGuards(registry.client(), root, current);
    expect(replayed.map((line) => line.split(" ")[0])).toEqual([
      "20260102-000000",
      "20260101-000000",
    ]);
    expect(registry.doc.stale.perRole).toEqual({});
  });

  it("leaves the current run, another repository and a settled guard alone", async () => {
    const registry = new FakeRegistry();
    const root = tempDir();
    // The one to replay.
    const killed = journeyGuard(registry, run(root, "20260101-000000"), "crash-resume");
    await killed.write({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    // Another repository's run, a settled guard and the current run's own guard.
    const other = journeyGuard(
      registry,
      run(root, "20260102-000000", { owner: "o", repo: "elsewhere" }),
      "ops-policy"
    );
    await other.write({ workLoop: { requireLinkedPr: false } });
    const settled = journeyGuard(registry, run(root, "20260103-000000"), "review-gate");
    await settled.write({ workLoop: { reviewerRoleRequired: true } });
    await settled.guard.restore(registry.client());
    const own = journeyGuard(registry, run(root, current.runId), "insight-catalogue");
    await own.write({ workLoop: { requireReview: false } });
    const writes = registry.updates().length;

    const replayed = await replayEarlierGuards(registry.client(), root, current);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toContain("20260101-000000 crash-resume");
    expect(registry.updates()).toHaveLength(writes + 1);
    expect(registry.doc.stale.perRole).toEqual({});
    expect(registry.doc.workLoop).toEqual({
      requireReview: false,
      requireLinkedPr: false,
      reviewerRoleRequired: false,
    });
    expect(entityOf(join(root, "20260102-000000"))?.cleanedAt).toBeUndefined();
    expect(entityOf(join(root, current.runId))?.cleanedAt).toBeUndefined();
  });

  it("fails when a guard cannot be put back and leaves it unreleased for the next run", async () => {
    const registry = new FakeRegistry();
    const root = tempDir();
    const { write } = journeyGuard(registry, run(root, "20260101-000000"), "ops-policy");
    await write({ workLoop: { requireReview: false } });

    registry.refuse.update_policy = "POLICY_DENIED";
    await expect(replayEarlierGuards(registry.client(), root, current)).rejects.toThrow(
      /POLICY_DENIED/
    );
    expect(entityOf(join(root, "20260101-000000"))?.cleanedAt).toBeUndefined();

    registry.refuse.update_policy = undefined;
    expect(await replayEarlierGuards(registry.client(), root, current)).toHaveLength(1);
    expect(registry.doc.workLoop.requireReview).toBe(true);
  });
});

describe("seedPolicyOverrides", () => {
  it("finds nothing on a clean policy", () => {
    expect(seedPolicyOverrides(new FakeRegistry().report())).toBeUndefined();
  });

  it("resets the sentinel thresholds and engineer limits, and only those", () => {
    const registry = new FakeRegistry();
    registry.change({
      insights: {
        thresholds: {
          throughputRecentDays: SHORT_THRESHOLDS.throughputRecentDays,
          // A team's own choice on a seed-touched key: not a sentinel value.
          stalledItemDays: 14,
        },
      },
      stale: { perRole: { engineer: PREVENTIVE_STALE_LIMIT_MINUTES } },
    });
    expect(seedPolicyOverrides(registry.report())?.args).toEqual({
      action: "update_policy",
      insights: { thresholds: { throughputRecentDays: null } },
      stale: { perRole: { engineer: null } },
    });
  });

  it("leaves a real team engineer limit alone", () => {
    const registry = new FakeRegistry();
    registry.change({ stale: { perRole: { engineer: 30 } } });
    expect(seedPolicyOverrides(registry.report())).toBeUndefined();
  });

  it("resets every threshold the journey set when a seed-only one is among them", () => {
    const registry = new FakeRegistry();
    registry.change({ insights: { thresholds: { ...SHORT_THRESHOLDS } } });
    const reset = seedPolicyOverrides(registry.report());
    expect(reset?.args).toEqual({
      action: "update_policy",
      insights: {
        thresholds: Object.fromEntries(Object.keys(SHORT_THRESHOLDS).map((key) => [key, null])),
      },
    });
    expect(reset?.described).toHaveLength(Object.keys(SHORT_THRESHOLDS).length);
  });

  it("leaves a team's own threshold of 1 alone through preflight's reset and sweep", async () => {
    // throughputMinBaselinePerWeek is 3 by default; a team may well want 1. The seed also sets 1.
    const registry = new FakeRegistry();
    registry.change({ insights: { thresholds: { throughputMinBaselinePerWeek: 1 } } });
    expect(seedPolicyOverrides(registry.report())).toBeUndefined();

    expect(await resetSeedPolicyOverrides(registry.client())).toEqual([]);
    const found = await sweep(registry.client(), { ...TARGET, olderThanMs: 0, apply: true });
    expect(found.found).toEqual([]);
    expect(registry.updates()).toEqual([]);
    expect(registry.doc.insights.thresholds).toEqual({ throughputMinBaselinePerWeek: 1 });
  });

  it("sweep leaves the seed's overrides alone unless the cutoff is zero: a live run holds them", async () => {
    const registry = new FakeRegistry();
    registry.change({ insights: { thresholds: { stalledItemDays: 0.0001 } } });

    const later = await sweep(registry.client(), { ...TARGET, olderThanMs: 1, apply: true });
    expect(later.found.map((f) => f.kind)).not.toContain("policy");
    expect(registry.doc.insights.thresholds).toEqual({ stalledItemDays: 0.0001 });

    const all = await sweep(registry.client(), { ...TARGET, olderThanMs: 0, apply: true });
    expect(all.found.map((f) => f.kind)).toContain("policy");
    expect(registry.doc.insights.thresholds).toEqual({});
  });

  it("does not take an engineer limit sentinel as proof that a threshold of 1 is the seed's", () => {
    const registry = new FakeRegistry();
    registry.change({
      insights: { thresholds: { rateLimitLowFraction: 1 } },
      stale: { perRole: { engineer: STALE_LIMIT_MINUTES } },
    });
    expect(seedPolicyOverrides(registry.report())?.args).toEqual({
      action: "update_policy",
      stale: { perRole: { engineer: null } },
    });
  });

  it("preflight sends the reset only when there is something to reset", async () => {
    const registry = new FakeRegistry();
    expect(await resetSeedPolicyOverrides(registry.client())).toEqual([]);
    expect(registry.updates()).toEqual([]);

    registry.change({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    expect(await resetSeedPolicyOverrides(registry.client())).toEqual([
      `stale.perRole.engineer=${STALE_LIMIT_MINUTES}`,
    ]);
    expect(registry.updates()).toHaveLength(1);
    expect(registry.doc.stale.perRole).toEqual({});
  });
});

describe("sweep", () => {
  it("lists the seed-made policy override as a leftover and resets it with apply", async () => {
    const registry = new FakeRegistry();
    registry.change({ stale: { perRole: { engineer: STALE_LIMIT_MINUTES } } });
    const client = registry.client();
    const dry = await sweep(client, { ...TARGET, olderThanMs: 0, apply: false });
    expect(dry.found.map((f) => f.kind)).toEqual(["policy"]);
    expect(registry.updates()).toEqual([]);

    const applied = await sweep(client, { ...TARGET, olderThanMs: 0, apply: true });
    expect(applied.failed).toBe(0);
    expect(registry.doc.stale.perRole).toEqual({});
  });
});
