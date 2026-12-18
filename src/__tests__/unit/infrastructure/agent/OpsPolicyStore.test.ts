import { describe, expect, it } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import { type OpsPolicyPatch, OpsPolicyPatchSchema } from "../../../../domain/policy";
import { OPS_POLICY_FILE, OpsPolicyStore } from "../../../../infrastructure/agent/OpsPolicyStore";
import { BriefService } from "../../../../services/briefs/BriefService";
import { FakeGitHub } from "../../../helpers/FakeGitHub";
import { agent, ago, MIN, NOW, snapshot } from "../../services/insights/snapshotFixture";

const sleep = async () => {};

function store(fake: FakeGitHub, options: ConstructorParameters<typeof OpsPolicyStore>[1] = {}) {
  return new OpsPolicyStore(fake.asFactory(), { sleep, now: () => NOW, ...options });
}

function seeded(): FakeGitHub {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  return fake;
}

describe("OpsPolicyStore", () => {
  it("answers the strict defaults without writing when nothing was ever stored", async () => {
    const fake = seeded();
    const policy = await store(fake).get();
    expect(policy.stale).toEqual({ defaultMinutes: 30, perRole: {} });
    expect(policy.workLoop).toEqual({
      requireReview: true,
      requireLinkedPr: true,
      reviewerRoleRequired: false,
    });
    expect(policy.insights).toEqual({ ackTtlHours: 168, thresholds: {} });
    expect(fake.contentWrites).toEqual([]);
  });

  it("a policy update survives a restart (a new store instance reads it from the registry branch)", async () => {
    const fake = seeded();
    await store(fake).update({ stale: { defaultMinutes: 90, perRole: { reviewer: 240 } } });

    expect(fake.fileText(AGENT_REGISTRY_BRANCH, OPS_POLICY_FILE)).toContain("90");
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, "registry.json")).toBe("[]");
    const afterRestart = await store(fake).get();
    expect(afterRestart.stale).toEqual({ defaultMinutes: 90, perRole: { reviewer: 240 } });
    expect(afterRestart.workLoop.requireReview).toBe(true);
  });

  it("the next digest uses the threshold set by update, not the built-in 30 minutes", async () => {
    const fake = seeded();
    const policies = store(fake);
    const snap = snapshot({
      agents: [
        agent({
          id: "w1",
          role: "worker",
          status: "working",
          currentTaskId: "5",
          lastHeartbeat: ago(45 * MIN),
        }),
      ],
    });
    const briefs = new BriefService({
      snapshots: { take: async () => snap },
      now: () => NOW,
      stalePolicy: async () => (await policies.get()).stale,
    });
    const flagged = async () =>
      (await briefs.swarmAttention("PVT_1")).swarm.attention.items.map(
        (a) => `${a.agentId}:${a.reason}`
      );

    expect(await flagged()).toEqual(["w1:stale"]);
    await policies.update({ stale: { defaultMinutes: 60 } });
    expect(await flagged()).toEqual([]);
    await policies.update({ stale: { perRole: { worker: 20 } } });
    expect(await flagged()).toEqual(["w1:stale"]);
  });

  it("another instance sees a change once its read cache expires; its own write is seen at once", async () => {
    const fake = seeded();
    let clock = 0;
    const realNow = Date.now;
    Date.now = () => realNow() + clock;
    try {
      const reader = store(fake, { cacheTtlMs: 1_000 });
      const writer = store(fake);
      expect((await reader.get()).stale.defaultMinutes).toBe(30);
      await writer.update({ stale: { defaultMinutes: 5 } });
      expect((await reader.get()).stale.defaultMinutes).toBe(30);
      clock = 2_000;
      expect((await reader.get()).stale.defaultMinutes).toBe(5);
      await reader.update({ stale: { defaultMinutes: 7 } });
      expect((await reader.get()).stale.defaultMinutes).toBe(7);
    } finally {
      Date.now = realNow;
    }
  });

  it("concurrent updates of different fields both survive the compare-and-swap retry", async () => {
    const fake = seeded();
    const a = store(fake);
    const b = store(fake);
    await a.update({ stale: { defaultMinutes: 45 } });

    fake.pauseWrites();
    const first = a.update({ workLoop: { requireLinkedPr: false } });
    const second = b.update({ stale: { perRole: { reviewer: 120 } } });
    await fake.waitForPendingWrites(2);
    fake.releaseOneWrite(0); // first commits
    fake.releaseOneWrite(0); // second presents a stale sha and loses
    await fake.waitForPendingWrites(1);
    fake.releaseWrites();
    await Promise.all([first, second]);

    const final = await store(fake).get();
    expect(final.stale).toEqual({ defaultMinutes: 45, perRole: { reviewer: 120 } });
    expect(final.workLoop).toEqual({
      requireReview: true,
      requireLinkedPr: false,
      reviewerRoleRequired: false,
    });
  });

  it("rejects non-descending bands", () => {
    for (const bands of [
      { critical: 50, high: 50, medium: 25 },
      { critical: 40, high: 60, medium: 25 },
      { critical: 101, high: 50, medium: 25 },
      { critical: 75, high: 50, medium: 0 },
    ]) {
      expect(OpsPolicyPatchSchema.safeParse({ insights: { bands } }).success).toBe(false);
    }
  });

  it("stores a team's severity bands and keeps them across unrelated updates", async () => {
    const fake = seeded();
    const s = store(fake);
    const bands = { critical: 60, high: 40, medium: 20 };
    expect((await s.update({ insights: { bands } })).insights.bands).toEqual(bands);
    const after = await s.update({ insights: { ackTtlHours: 24 } });
    expect(after.insights.bands).toEqual(bands);
  });

  it("a patch that changes nothing writes nothing", async () => {
    const fake = seeded();
    const s = store(fake);
    await s.update({ stale: { defaultMinutes: 30 }, workLoop: { requireReview: true } });
    expect(fake.contentWrites).toEqual([]);
  });

  it("a null role removes its override", async () => {
    const fake = seeded();
    const s = store(fake);
    await s.update({ stale: { perRole: { reviewer: 240, worker: 10 } } });
    const after = await s.update({ stale: { perRole: { reviewer: null } } });
    expect(after.stale.perRole).toEqual({ worker: 10 });
  });

  it("refuses to overwrite a corrupt policy file", async () => {
    const fake = seeded();
    await fake
      .asFactory()
      .getOctokit()
      .rest.repos.createOrUpdateFileContents({
        owner: "o",
        repo: "r",
        path: OPS_POLICY_FILE,
        branch: AGENT_REGISTRY_BRANCH,
        message: "corrupt",
        content: Buffer.from("{not json").toString("base64"),
      });
    const writes = fake.contentWrites.length;
    await expect(store(fake).update({ stale: { defaultMinutes: 10 } })).rejects.toThrow(
      /malformed|invalid/i
    );
    expect(fake.contentWrites.length).toBe(writes);
  });

  it.each<[string, OpsPolicyPatch | unknown, RegExp]>([
    ["a non-positive threshold", { stale: { defaultMinutes: 0 } }, /stale\.defaultMinutes/],
    [
      "a negative role threshold",
      { stale: { perRole: { reviewer: -5 } } },
      /stale\.perRole\.reviewer/,
    ],
    ["an unknown field", { workLoop: { requireMerge: true } }, /requireMerge/],
    ["an empty patch", {}, /changes nothing/],
  ])("OpsPolicyPatchSchema refuses %s, naming the field", (_n, patch, message) => {
    const parsed = OpsPolicyPatchSchema.safeParse(patch);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")).toMatch(
        message
      );
    }
  });
});

describe("OpsPolicyStore: a write GitHub answered with a 5xx", () => {
  const SERVER_ERROR = { status: 500, message: "Internal Server Error" };
  const patch: OpsPolicyPatch = { stale: { defaultMinutes: 90 } };
  const outcomes = (fake: FakeGitHub) => fake.contentWrites.map((write) => write.outcome);

  it("that landed is a success, and the policy holds the patch once", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const updated = await store(fake).update(patch);

    expect(updated.stale.defaultMinutes).toBe(90);
    expect(outcomes(fake)).toEqual(["committed"]);
    expect((await store(fake).get()).stale.defaultMinutes).toBe(90);
  });

  it("that did not land is replayed and lands", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

    const updated = await store(fake).update(patch);

    expect(updated.stale.defaultMinutes).toBe(90);
    expect(outcomes(fake)).toEqual(["rejected", "committed"]);
  });

  it("that keeps failing surfaces GitHub's error after the replays", async () => {
    const fake = seeded();
    fake.rejectContentWrites(SERVER_ERROR);

    await expect(store(fake).update(patch)).rejects.toMatchObject({ status: 500 });

    expect(outcomes(fake)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
  });

  it("that landed, with another writer on top, is not applied a second time", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: () => {
        // Another writer turns the review requirement off on top of this call's own commit.
        const text = fake.fileText(AGENT_REGISTRY_BRANCH, OPS_POLICY_FILE) ?? "";
        const document = JSON.parse(text);
        document.workLoop = { ...document.workLoop, requireReview: false };
        fake.rivalWrite(OPS_POLICY_FILE, JSON.stringify(document, null, 2));
      },
    });

    const updated = await store(fake).update(patch);

    // The patch is already in: nothing more is written, and the rival's change stays.
    expect(updated.stale.defaultMinutes).toBe(90);
    expect(updated.workLoop.requireReview).toBe(false);
    expect(outcomes(fake)).toEqual(["committed"]);
  });
});
