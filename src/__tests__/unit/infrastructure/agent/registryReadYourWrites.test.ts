import { describe, expect, it } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import { applyAck } from "../../../../domain/insights/state";
import type { InsightStateDocument } from "../../../../domain/insights/types";
import { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import { OpsPolicyStore } from "../../../../infrastructure/agent/OpsPolicyStore";
import { InsightStateStore } from "../../../../infrastructure/insights/InsightStateStore";
import { InsightService } from "../../../../services/insights/InsightService";
import { FakeGitHub } from "../../../helpers/FakeGitHub";
import { healthySnapshot, MIN, NOW } from "../../services/insights/snapshotFixture";

// GitHub's contents API can answer a read right after a commit with the version that commit replaced.
const sleep = async () => {};

function lagging(reads = 3): FakeGitHub {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  fake.serveStaleReadsAfterWrite(reads);
  return fake;
}

const RATE_ID = "rate_limit_pressure:repo:o/r";
const ackOf = (id: string, by: string) => (doc: InsightStateDocument) =>
  applyAck(doc, { insightId: id, by, scoreAtAck: 40 }, NOW);

function worker(id: string): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
  };
}

describe("read-your-writes on agent-registry branch files", () => {
  it("insights list hides a just-snoozed insight even while GitHub serves the pre-snooze state", async () => {
    const fake = lagging();
    const state = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });
    const base = healthySnapshot();
    const service = new InsightService({
      snapshots: {
        take: async () => ({
          ...base,
          meta: { ...base.meta, rateLimitRemaining: 900, rateLimitLimit: 5000 },
        }),
      },
      state,
      now: () => NOW,
    });
    // Seed an unrelated ack first so the snooze overwrites an existing blob (stale read = real old doc).
    await state.update("PVT_1", ackOf("seed:project:x", "seed"));

    const snoozed = await service.snooze({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "bob",
      until: new Date(NOW.getTime() + 60 * MIN).toISOString(),
    });
    expect(snoozed.ok).toBe(true);

    const listed = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(listed.items.map((i) => i.id)).not.toContain(RATE_ID);
  });

  it("the first-ever write is visible although GitHub still answers 404 for the new file", async () => {
    const fake = lagging();
    const state = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });
    await state.update("PVT_1", ackOf("a:project:x", "alice"));
    expect((await state.read("PVT_1")).acks["a:project:x"]?.by).toBe("alice");
  });

  it("a policy read after update returns the new value even when the cache is off", async () => {
    const fake = lagging();
    const policies = new OpsPolicyStore(fake.asFactory(), { sleep, now: () => NOW, cacheTtlMs: 0 });
    await policies.update({ stale: { defaultMinutes: 90, perRole: {} } });
    await policies.update({ stale: { defaultMinutes: 120, perRole: {} } });
    expect((await policies.get()).stale.defaultMinutes).toBe(120);
  });

  it("a registry read after an agent update returns the update", async () => {
    const fake = lagging();
    const agents = new AgentStore(fake.asFactory(), { sleep });
    await agents.createAgent(worker("w1"));
    await agents.updateAgent("w1", (a) => ({ ...a, status: "working" }));
    expect((await agents.getAgent("w1"))?.status).toBe("working");
  });

  it("another process's later write wins over what this process remembers writing", async () => {
    const fake = lagging(0);
    const mine = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });
    const theirs = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });

    await mine.update("PVT_1", ackOf("a:project:x", "alice"));
    await theirs.update("PVT_1", ackOf("b:project:x", "bob"));

    const seen = await mine.read("PVT_1");
    expect(Object.keys(seen.acks).sort()).toEqual(["a:project:x", "b:project:x"]);
  });

  it("stops overriding once GitHub catches up, so a later foreign write is not masked", async () => {
    const fake = lagging(1);
    const mine = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });
    const theirs = new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW });
    await mine.update("PVT_1", ackOf("a:project:x", "alice")); // lag: next read is stale
    await mine.read("PVT_1"); // stale read served from our write
    await mine.read("PVT_1"); // GitHub caught up; pin dropped
    fake.serveStaleReadsAfterWrite(0); // the foreign write is served fresh
    await theirs.update("PVT_1", ackOf("b:project:x", "bob"));
    expect(Object.keys((await mine.read("PVT_1")).acks).sort()).toContain("b:project:x");
  });

  it("a write racing a stale base conflicts and converges without losing either update", async () => {
    const fake = lagging(0);
    const a = new AgentStore(fake.asFactory(), { sleep });
    const b = new AgentStore(fake.asFactory(), { sleep });
    await a.createAgent(worker("w1"));
    await a.createAgent(worker("w2"));

    // Both start from the same base; the loser of the compare-and-swap re-reads and re-applies.
    await Promise.all([
      a.updateAgent("w1", (x) => ({ ...x, status: "working" })),
      b.updateAgent("w2", (x) => ({ ...x, status: "blocked" })),
    ]);

    const byId = Object.fromEntries(fake.registryAgents().map((x) => [x.id, x.status]));
    expect(byId).toEqual({ w1: "working", w2: "blocked" });
  });
});
