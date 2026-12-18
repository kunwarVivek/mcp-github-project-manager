import { describe, expect, it, vi } from "vitest";
import type { ProjectSnapshot } from "../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../domain/insights/state";
import type { InsightStateDocument } from "../../../../domain/insights/types";
import { resolveInsightPolicy } from "../../../../services/insights/detectors";
import {
  InsightService,
  type InsightStatePort,
} from "../../../../services/insights/InsightService";
import { ago, DAY, healthySnapshot, item, MIN, NOW } from "./snapshotFixture";

/** In-memory state port, one document per project; `fail` makes reads/writes throw. */
class MemoryState implements InsightStatePort {
  docs = new Map<string, InsightStateDocument>();
  writes = 0;
  failRead: Error | undefined;
  failWrite: Error | undefined;
  /** The document of the default test project. */
  get doc(): InsightStateDocument {
    return this.docOf("PVT_1");
  }
  set doc(value: InsightStateDocument) {
    this.docs.set("PVT_1", value);
  }
  docOf(projectId: string): InsightStateDocument {
    return this.docs.get(projectId) ?? emptyInsightState(NOW);
  }
  async read(projectId: string): Promise<InsightStateDocument> {
    if (this.failRead) throw this.failRead;
    return structuredClone(this.docOf(projectId));
  }
  async update(
    projectId: string,
    mutator: (fresh: InsightStateDocument) => InsightStateDocument
  ): Promise<InsightStateDocument> {
    if (this.failWrite) throw this.failWrite;
    const current = this.docOf(projectId);
    const next = mutator(structuredClone(current));
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      this.docs.set(projectId, next);
      this.writes++;
    }
    return next;
  }
}

function setup(initial: ProjectSnapshot) {
  const state = new MemoryState();
  const holder = { snapshot: initial, now: NOW };
  const service = new InsightService({
    snapshots: { take: async () => holder.snapshot },
    state,
    now: () => holder.now,
  });
  return { state, holder, service };
}

function withRate(remaining: number): ProjectSnapshot {
  const base = healthySnapshot();
  return { ...base, meta: { ...base.meta, rateLimitRemaining: remaining, rateLimitLimit: 5000 } };
}

const RATE_ID = "rate_limit_pressure:repo:o/r";

describe("InsightService.list", () => {
  it("returns nothing for a healthy project", async () => {
    const { service } = setup(healthySnapshot());
    const result = await service.list({ projectId: "PVT_1", role: "pm" });
    expect(result.items).toEqual([]);
    expect(result.suppressed).toEqual({ count: 0, byType: {} });
    expect(result.warnings).toEqual([]);
  });

  it("shows each role only what addresses it, worst first", async () => {
    const base = healthySnapshot();
    const snap: ProjectSnapshot = {
      ...base,
      meta: { ...base.meta, rateLimitRemaining: 100, rateLimitLimit: 5000 },
      items: [...base.items, item({ number: 470, rejectionCount: 3 })],
    };
    const { service } = setup(snap);
    const pm = await service.list({ projectId: "PVT_1", role: "pm" });
    expect(pm.items.map((i) => i.type)).toEqual(["rejection_loop"]);
    const orch = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(orch.items.map((i) => i.type).sort()).toEqual(["rate_limit_pressure", "rejection_loop"]);
    const scores = orch.items.map((i) => i.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it("collapses items that share a root cause into one insight on the root", async () => {
    const base = healthySnapshot();
    // #8 is blocked by #7; both are in a rejection loop -> one insight, root #7.
    const snap: ProjectSnapshot = {
      ...base,
      items: [
        ...base.items,
        item({ number: 7, rejectionCount: 3 }),
        item({ number: 8, rejectionCount: 4, blockedBy: [{ number: 7, state: "open" }] }),
      ],
    };
    const { service } = setup(snap);
    const result = await service.list({ projectId: "PVT_1", role: "pm" });
    const loops = result.items.filter((i) => i.type === "rejection_loop");
    expect(loops).toHaveLength(1);
    expect(loops[0]?.subject.ref).toBe("#7");
    expect(loops[0]?.relatedSubjects.map((s) => s.ref)).toEqual(["#8"]);
    expect(loops[0]?.headline).toMatch(/\(\+1 related\)$/);
  });

  it("collapses a blocked chain into one insight", async () => {
    const base = healthySnapshot();
    const snap: ProjectSnapshot = {
      ...base,
      items: [
        ...base.items,
        item({ number: 100 }),
        item({ number: 101, blockedBy: [{ number: 100, state: "open" }] }),
        item({ number: 102, blockedBy: [{ number: 101, state: "open" }] }),
      ],
    };
    const { service } = setup(snap);
    const result = await service.list({ projectId: "PVT_1", role: "pm" });
    const chains = result.items.filter((i) => i.type === "blocked_chain");
    expect(chains).toHaveLength(1);
    expect(chains[0]?.subject.ref).toBe("#100");
    expect(chains[0]?.relatedSubjects).toHaveLength(2);
  });

  it("filters by type and pages the rest of the ranking by cursor", async () => {
    const base = healthySnapshot();
    const snap: ProjectSnapshot = {
      ...base,
      meta: { ...base.meta, rateLimitRemaining: 100, rateLimitLimit: 5000 },
      items: [...base.items, item({ number: 470, rejectionCount: 3 })],
    };
    const { service } = setup(snap);
    const only = await service.list({
      projectId: "PVT_1",
      role: "orchestrator",
      types: ["rejection_loop"],
    });
    expect(only.items.map((i) => i.type)).toEqual(["rejection_loop"]);
    const cut = await service.list({ projectId: "PVT_1", role: "orchestrator", limit: 1 });
    expect(cut.items).toHaveLength(1);
    // The rest of the ranking is one cursor away, not hidden.
    expect(cut.total).toBe(2);
    expect(cut.pageInfo.hasMore).toBe(true);
    const second = await service.list({
      projectId: "PVT_1",
      role: "orchestrator",
      limit: 1,
      cursor: cut.pageInfo.nextCursor,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(cut.items[0]?.id);
    expect(second.pageInfo.hasMore).toBe(false);
  });

  it("says when the snapshot was truncated", async () => {
    const base = healthySnapshot();
    const snap: ProjectSnapshot = {
      ...base,
      meta: {
        ...base.meta,
        truncation: {
          items: true,
          pullRequests: false,
          milestones: false,
          notes: ["items capped at 2000 of 2310"],
        },
      },
    };
    const { service } = setup(snap);
    const result = await service.list({ projectId: "PVT_1", role: "pm" });
    expect(result.snapshot.truncated).toBe(true);
    expect(result.snapshot.truncationNotes).toEqual(["items capped at 2000 of 2310"]);
  });
});

describe("ack / snooze", () => {
  it("hides an acked insight until it worsens by the resurface delta, and reports it as suppressed", async () => {
    const { service, holder } = setup(withRate(900));
    const first = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(first.items.map((i) => i.id)).toEqual([RATE_ID]);

    const ack = await service.ack({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "alice",
      note: "known",
    });
    expect(ack.ok).toBe(true);

    const hidden = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(hidden.items).toEqual([]);
    expect(hidden.suppressed).toEqual({ count: 1, byType: { rate_limit_pressure: 1 } });

    // Slightly worse: still hidden.
    holder.snapshot = withRate(800);
    expect((await service.list({ projectId: "PVT_1", role: "orchestrator" })).items).toEqual([]);

    // Much worse (budget gone): resurfaces, still carrying who acknowledged it.
    holder.snapshot = withRate(0);
    const back = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(back.items.map((i) => i.id)).toEqual([RATE_ID]);
    expect(back.items[0]?.ack?.by).toBe("alice");
  });

  it("an acked insight that resolves and recurs is new again", async () => {
    const { service, holder } = setup(withRate(900));
    await service.list({ projectId: "PVT_1", role: "orchestrator" });
    await service.ack({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "alice",
    });

    holder.snapshot = healthySnapshot(); // resolved
    await service.list({ projectId: "PVT_1", role: "orchestrator" });

    holder.snapshot = withRate(900); // recurs
    const again = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(again.items.map((i) => i.id)).toEqual([RATE_ID]);
    expect(again.items[0]?.ack).toBeUndefined();
  });

  it("does not forget acks when a partial read (type filter) or a truncated snapshot omits the insight", async () => {
    const { service, state, holder } = setup(withRate(900));
    await service.list({ projectId: "PVT_1", role: "orchestrator" });
    await service.ack({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "alice",
    });

    await service.list({ projectId: "PVT_1", role: "orchestrator", types: ["rejection_loop"] });
    expect(state.doc.acks[`orchestrator|${RATE_ID}`]).toBeDefined();

    const base = healthySnapshot();
    holder.snapshot = {
      ...base,
      meta: {
        ...base.meta,
        truncation: { items: true, pullRequests: false, milestones: false, notes: ["cap"] },
      },
    };
    await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(state.doc.acks[`orchestrator|${RATE_ID}`]).toBeDefined();
  });

  it("snooze hides until the deadline, then the insight shows again", async () => {
    const { service, holder } = setup(withRate(900));
    const until = new Date(NOW.getTime() + 60 * MIN).toISOString();
    const snooze = await service.snooze({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "bob",
      until,
    });
    expect(snooze.ok).toBe(true);
    expect((await service.list({ projectId: "PVT_1", role: "orchestrator" })).items).toEqual([]);

    holder.now = new Date(NOW.getTime() + 2 * 60 * MIN);
    const after = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(after.items.map((i) => i.id)).toContain(RATE_ID);
  });

  it("unsnooze brings the insight back immediately", async () => {
    const { service } = setup(withRate(900));
    const until = new Date(NOW.getTime() + 24 * 60 * MIN).toISOString();
    await service.snooze({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "bob",
      until,
    });
    const out = await service.unsnooze({ projectId: "PVT_1", insightId: RATE_ID });
    expect(out).toMatchObject({ ok: true, data: { removed: true } });
    expect((await service.list({ projectId: "PVT_1", role: "orchestrator" })).items).toHaveLength(
      1
    );
    expect(await service.unsnooze({ projectId: "PVT_1", insightId: RATE_ID })).toMatchObject({
      data: { removed: false },
    });
  });

  it("refuses to ack or snooze an insight nothing raises, writing nothing", async () => {
    const { service, state } = setup(healthySnapshot());
    const ack = await service.ack({
      projectId: "PVT_1",
      insightId: "pr_ci_red:pr:#9",
      role: "orchestrator",
      by: "a",
    });
    expect(ack).toMatchObject({ ok: false, code: "INSIGHT_NOT_FOUND" });
    expect(state.writes).toBe(0);
  });

  it("rejects a snooze deadline in the past", async () => {
    const { service, state } = setup(withRate(900));
    const out = await service.snooze({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "bob",
      until: new Date(NOW.getTime() - DAY).toISOString(),
    });
    expect(out).toMatchObject({ ok: false, code: "INVALID_SNOOZE_UNTIL" });
    expect(state.doc.snoozes).toEqual({});
  });

  it("never reports success when the state write failed", async () => {
    const { service, state } = setup(withRate(900));
    state.failWrite = new Error("403 contents: write required");
    await expect(
      service.ack({ projectId: "PVT_1", insightId: RATE_ID, role: "orchestrator", by: "alice" })
    ).rejects.toThrow(/403/);
  });
});

describe("state failures do not blind the digest", () => {
  it("still lists insights, with a warning, when state is unreadable", async () => {
    const { service, state } = setup(withRate(900));
    state.failRead = new Error("corrupt state");
    const result = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(result.items.map((i) => i.id)).toEqual([RATE_ID]);
    expect(result.warnings.join(" ")).toMatch(/corrupt state/);
  });

  it("still lists insights, with a warning, when first-seen cannot be saved", async () => {
    const { service, state } = setup(withRate(900));
    state.failWrite = new Error("branch protected");
    const result = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(result.items).toHaveLength(1);
    expect(result.warnings.join(" ")).toMatch(/not saved/);
  });

  it("keeps first-seen stable across lists", async () => {
    const { service, holder } = setup(withRate(900));
    const firstSeen = (r: Awaited<ReturnType<typeof service.list>>) =>
      r.items.find((i) => i.id === RATE_ID)?.firstSeenAt;
    const first = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    holder.now = new Date(NOW.getTime() + 3 * 60 * MIN);
    const later = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(firstSeen(first)).toBe(NOW.toISOString());
    expect(firstSeen(later)).toBe(NOW.toISOString());
  });
});

describe("state is per project", () => {
  function twoProjects() {
    const state = new MemoryState();
    const holder = { now: NOW };
    const snapshots: Record<string, ProjectSnapshot> = {
      A: healthySnapshot(),
      B: withRate(900),
    };
    const service = new InsightService({
      snapshots: { take: async (projectId) => snapshots[projectId] as ProjectSnapshot },
      state,
      now: () => holder.now,
    });
    return { state, holder, service };
  }

  it("an ack on project B survives a complete list of project A", async () => {
    const { service, holder, state } = twoProjects();
    const firstB = await service.list({ projectId: "B", role: "orchestrator" });
    const firstSeen = firstB.items.find((i) => i.id === RATE_ID)?.firstSeenAt;
    await service.ack({ projectId: "B", insightId: RATE_ID, role: "orchestrator", by: "alice" });

    expect((await service.list({ projectId: "A", role: "orchestrator" })).items).toEqual([]);
    holder.now = new Date(NOW.getTime() + 10 * MIN);
    const b = await service.list({ projectId: "B", role: "orchestrator" });

    expect(b.items).toEqual([]);
    expect(b.suppressed.count).toBe(1);
    expect(state.docOf("B").firstSeen[RATE_ID]).toBe(firstSeen);
    expect(state.docOf("A").acks).toEqual({});
  });

  it("an unsnooze on project A leaves project B's snooze", async () => {
    const { service } = twoProjects();
    const until = new Date(NOW.getTime() + 24 * 60 * MIN).toISOString();
    await service.snooze({
      projectId: "B",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "bob",
      until,
    });
    expect(await service.unsnooze({ projectId: "A", insightId: RATE_ID })).toMatchObject({
      data: { removed: false },
    });
    expect((await service.list({ projectId: "B", role: "orchestrator" })).items).toEqual([]);
  });

  it("an acked insight folded into a cause keeps its ack and first-seen", async () => {
    // #60 was claimed three days ago with no PR; once its agent's budget is spent the claim
    // stalls because of that, so the cause absorbs the symptom.
    const claimed = (spent: boolean) => {
      const base = healthySnapshot();
      return {
        ...base,
        items: [...base.items, item({ number: 60, claimedBy: "a1", claimedAt: ago(3 * DAY) })],
        agents: base.agents.map((a) => ({
          ...a,
          budget: { ...(a.budget as NonNullable<typeof a.budget>), used: spent ? 1000 : 100 },
        })),
      };
    };
    const { state, holder, service } = setup(claimed(false));
    const before = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    const blocked = before.items.find((i) => i.type === "claim_without_progress");
    expect(blocked).toBeDefined();
    await service.ack({
      projectId: "PVT_1",
      insightId: blocked?.id as string,
      role: "orchestrator",
      by: "alice",
    });

    holder.snapshot = claimed(true);
    holder.now = new Date(NOW.getTime() + 60 * MIN);
    const folded = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(folded.items.find((i) => i.type === "budget_exhausted")?.foldedIds).toContain(
      blocked?.id
    );
    expect(state.doc.acks[`orchestrator|${blocked?.id}`]).toBeDefined();
    expect(state.doc.firstSeen[blocked?.id as string]).toBe(NOW.toISOString());
  });
});

describe("severity bands", () => {
  it("team bands list an insight whose score is below the default critical cut-off as critical", async () => {
    const defaults = setup(withRate(900));
    const [base] = (await defaults.service.list({ projectId: "PVT_1", role: "orchestrator" }))
      .items;
    expect(base?.severity).not.toBe("critical");
    const score = base?.score as number;

    const service = new InsightService({
      snapshots: { take: async () => withRate(900) },
      state: new MemoryState(),
      now: () => NOW,
      getPolicy: async () =>
        resolveInsightPolicy({
          bands: { critical: Math.max(3, Math.floor(score)), high: 2, medium: 1 },
        }),
    });
    const [team] = (await service.list({ projectId: "PVT_1", role: "orchestrator" })).items;
    expect(team?.severity).toBe("critical");
  });
});

describe("recommend-only", () => {
  it("reads the project once per list, however many detectors run", async () => {
    const take = vi.fn(async () => withRate(0));
    const service = new InsightService({
      snapshots: { take },
      state: new MemoryState(),
      now: () => NOW,
    });
    const result = await service.list({ projectId: "PVT_1", role: "orchestrator" });
    expect(take).toHaveBeenCalledTimes(1);
    expect(result.items[0]?.next.length).toBeGreaterThan(0);
  });
});
