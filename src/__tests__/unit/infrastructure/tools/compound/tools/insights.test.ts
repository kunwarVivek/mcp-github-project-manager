import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import type { ProjectSnapshot } from "../../../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../../../domain/insights/state";
import type { Insight, InsightStateDocument } from "../../../../../../domain/insights/types";
import { setTokenIdentity } from "../../../../../../infrastructure/tools/compound/shared/runtime";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeInsights } from "../../../../../../infrastructure/tools/compound/tools/insights/executor";
import { insightsTool } from "../../../../../../infrastructure/tools/compound/tools/insights/schema";
import {
  InsightService,
  type InsightStatePort,
} from "../../../../../../services/insights/InsightService";
import { healthySnapshot, item, NOW } from "../../../../services/insights/snapshotFixture";

const runtime = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/runtime", async (importActual) => ({
  ...(await importActual<object>()),
  getInsightService: () => runtime.service,
}));

class MemoryState implements InsightStatePort {
  doc: InsightStateDocument = emptyInsightState(NOW);
  async read(_projectId: string) {
    return structuredClone(this.doc);
  }
  async update(_projectId: string, mutator: (fresh: InsightStateDocument) => InsightStateDocument) {
    this.doc = mutator(structuredClone(this.doc));
    return this.doc;
  }
}

/** Rate-limit pressure (orchestrator) plus four independent rejection loops (pm, em, orchestrator). */
function troubledSnapshot(): ProjectSnapshot {
  const base = healthySnapshot();
  return {
    ...base,
    meta: { ...base.meta, rateLimitRemaining: 100, rateLimitLimit: 5000 },
    items: [
      ...base.items,
      ...[470, 471, 472, 473].map((number) => item({ number, rejectionCount: 3 })),
    ],
  };
}

let state: MemoryState;

beforeEach(() => {
  state = new MemoryState();
  runtime.service = new InsightService({
    snapshots: { take: async () => troubledSnapshot() },
    state,
    now: () => NOW,
  });
  setTokenIdentity(undefined);
});

const list = (over: Record<string, unknown> = {}) =>
  executeInsights({
    action: "list",
    projectId: "PVT_1",
    role: "orchestrator",
    limit: 10,
    ...over,
  } as never) as Promise<{
    items: Insight[];
    total?: number;
    pageInfo: { hasMore: boolean; nextCursor?: string };
    suppressed: { count: number };
  }>;

describe("insights list", () => {
  it("shows a role only what addresses it and pages the rest by cursor", async () => {
    const pm = await list({ role: "pm" });
    expect(pm.items.every((i) => i.roles.includes("pm"))).toBe(true);
    const first = await list({ limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.total).toBe(2);
    expect(first.pageInfo.hasMore).toBe(true);
    const second = await list({ limit: 1, cursor: first.pageInfo.nextCursor });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(second.pageInfo.hasMore).toBe(false);
  });

  it("folds the four near-identical rejection loops into one insight naming all four", async () => {
    const { items } = await list();
    const loops = items.filter((i) => i.type === "rejection_loop");
    expect(loops).toHaveLength(1);
    expect(loops[0]?.group?.count).toBe(4);
    expect(loops[0]?.group?.refs).toHaveLength(4);
    expect(new Set(loops[0]?.group?.refs).size).toBe(4);
    expect(loops[0]?.next).toHaveLength(1);
  });

  it("tells the caller how to fix a missing project instead of failing on an undefined id", async () => {
    await expect(
      executeInsights({ action: "list", role: "pm", limit: 10 } as never)
    ).rejects.toThrow(/PROJECT_ID/);
  });
});

describe("insights list_all", () => {
  it("follows nextCursor through every insight exactly once", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeInsights({
        action: "list_all",
        projectId: "PVT_1",
        limit: 1,
        view: "summary",
        cursor,
      } as never)) as ListResult<{ id: string; headline: string; next: unknown[] }>;
      expect(listResultViolations(page)).toEqual([]);
      expect(page.view).toBe("summary");
      // The summary keeps the ready-to-send calls: an agent acts without a second read.
      expect(page.items.every((i) => i.next.length >= 1)).toBe(true);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(seen.length);
    const everything = (await executeInsights({
      action: "list_all",
      projectId: "PVT_1",
      limit: 100,
      view: "detail",
    } as never)) as ListResult<Insight>;
    expect(everything.pageInfo.hasMore).toBe(false);
    expect([...seen].sort()).toEqual(everything.items.map((i) => i.id).sort());
    expect(everything.items[0]?.next.length).toBeGreaterThan(0);
  });

  it("rejects a cursor that is not one of ours", async () => {
    await expect(
      executeInsights({
        action: "list_all",
        projectId: "PVT_1",
        limit: 2,
        view: "summary",
        cursor: "bogus",
      } as never)
    ).rejects.toThrow(/Invalid cursor/);
  });
});

describe("insights ack and snooze", () => {
  const firstId = async () => (await list()).items[0]?.id as string;

  it("hides an acknowledged insight and records who acknowledged it", async () => {
    const id = await firstId();
    setTokenIdentity("octocat");

    const outcome = (await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: id,
      role: "orchestrator",
      note: "on it",
    } as never)) as { ok: boolean; data: { ack: { by: string } } };

    expect(outcome.ok).toBe(true);
    expect(outcome.data.ack.by).toBe("octocat");
    expect((await list()).items.map((i) => i.id)).not.toContain(id);
  });

  it("attributes the ack to the agent when an agentId is given", async () => {
    const id = await firstId();
    setTokenIdentity("octocat");

    const outcome = (await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: id,
      role: "orchestrator",
      agentId: "agent-7",
    } as never)) as { data: { ack: { by: string } } };

    expect(outcome.data.ack.by).toBe("agent-7");
  });

  it("an ack with ttlHours expires that many hours after it is recorded", async () => {
    const id = await firstId();

    const outcome = (await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: id,
      role: "orchestrator",
      ttlHours: 2,
    } as never)) as { data: { ack: { expiresAt?: string } } };

    expect(Date.parse(outcome.data.ack.expiresAt as string)).toBe(NOW.getTime() + 2 * 3_600_000);
  });

  it("rejects a non-positive ttlHours", () => {
    expect(
      insightsTool.schema.safeParse({ action: "ack", insightId: "x", role: "pm", ttlHours: 0 })
        .success
    ).toBe(false);
  });

  it("refuses to acknowledge an insight nothing raises any more", async () => {
    const outcome = await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: "stalled_item:#999",
      role: "pm",
    } as never);

    // The dead end points at the call that lists what is raised now.
    expect(outcome).toMatchObject({
      ok: false,
      code: "INSIGHT_NOT_FOUND",
      nextActions: [
        {
          tool: "insights",
          effect: "read",
          args: { action: "list", projectId: "PVT_1", role: "pm" },
        },
      ],
    });
  });

  it("points at the addressed role's list when the insight is not for the acknowledging role", async () => {
    const rate = (await list()).items.find((i) => i.type === "rate_limit_pressure");
    expect(rate?.roles).not.toContain("pm");
    const outcome = await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: rate?.id,
      role: "pm",
    } as never);
    expect(outcome).toMatchObject({
      ok: false,
      code: "INSIGHT_NOT_FOR_ROLE",
      nextActions: [{ args: { action: "list", role: rate?.roles[0] } }],
    });
  });

  it("refuses a snooze that ends in the past", async () => {
    const outcome = await executeInsights({
      action: "snooze",
      projectId: "PVT_1",
      insightId: await firstId(),
      role: "orchestrator",
      until: "2020-01-01T00:00:00Z",
    } as never);

    expect(outcome).toMatchObject({ ok: false, code: "INVALID_SNOOZE_UNTIL" });
  });

  it("snoozes, recommends a valid undo, and the insight returns after the undo", async () => {
    const id = await firstId();
    const outcome = (await executeInsights({
      action: "snooze",
      projectId: "PVT_1",
      insightId: id,
      role: "orchestrator",
      until: "2026-03-20T00:00:00Z",
    } as never)) as { ok: boolean; nextActions: Array<{ tool: string; args: unknown }> };

    expect(outcome.ok).toBe(true);
    expect((await list()).items.map((i) => i.id)).not.toContain(id);
    expect(outcome.nextActions.length).toBeGreaterThan(0);
    for (const next of outcome.nextActions) {
      expect(next.tool).toBe("insights");
      expect(insightsTool.schema.safeParse(next.args).success).toBe(true);
    }

    const undo = outcome.nextActions[0]?.args as never;
    expect(await executeInsights(undo)).toMatchObject({ ok: true });
    expect((await list()).items.map((i) => i.id)).toContain(id);
  });

  it("treats unsnooze of something never snoozed as success", async () => {
    expect(
      await executeInsights({ action: "unsnooze", projectId: "PVT_1", insightId: "x" } as never)
    ).toMatchObject({
      ok: true,
      data: { removed: false },
    });
  });
});

describe("insights input contract", () => {
  it("requires a role, rejects unknown parameters and a malformed snooze time", () => {
    expect(explainInvalidCall(insightsTool, { action: "list" })).toMatch(/role/);
    expect(explainInvalidCall(insightsTool, { action: "list", role: "pm", rol: "x" })).toMatch(
      /'rol'/
    );
    expect(
      explainInvalidCall(insightsTool, {
        action: "snooze",
        insightId: "a",
        role: "pm",
        until: "next tuesday",
      })
    ).toBeDefined();
  });

  it("requires the acting role for ack and snooze, so one role's ack cannot silence another", () => {
    expect(explainInvalidCall(insightsTool, { action: "ack", insightId: "a" })).toMatch(/role/);
    expect(
      explainInvalidCall(insightsTool, {
        action: "snooze",
        insightId: "a",
        until: "2030-01-01T00:00:00Z",
      })
    ).toMatch(/role/);
    expect(
      explainInvalidCall(insightsTool, { action: "ack", insightId: "a", role: "pm" })
    ).toBeUndefined();
  });

  it("declares reads as read and state changes as write", () => {
    const effects = Object.fromEntries(insightsTool.specs.map((s) => [s.name, s.effect]));
    expect(effects).toEqual({
      list: "read",
      list_all: "read",
      ack: "write",
      snooze: "write",
      unsnooze: "write",
    });
  });
});
