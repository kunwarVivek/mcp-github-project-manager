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
  async read() {
    return structuredClone(this.doc);
  }
  async update(mutator: (fresh: InsightStateDocument) => InsightStateDocument) {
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
  } as never) as Promise<{ items: Insight[]; suppressed: { count: number } }>;

describe("insights list", () => {
  it("shows a role only what addresses it and says what the limit cut off", async () => {
    const pm = await list({ role: "pm" });
    expect(pm.items.every((i) => i.roles.includes("pm"))).toBe(true);
    const all = await list({ limit: 2 });
    expect(all.items).toHaveLength(2);
    expect(all.suppressed.count).toBeGreaterThan(0);
  });

  it("tells the caller how to fix a missing project instead of failing on an undefined id", async () => {
    await expect(
      executeInsights({ action: "list", role: "pm", limit: 10 } as never)
    ).rejects.toThrow(/INSIGHT_PROJECT_ID/);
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
        limit: 2,
        view: "summary",
        cursor,
      } as never)) as ListResult<{ id: string; headline: string }>;
      expect(listResultViolations(page)).toEqual([]);
      expect(page.view).toBe("summary");
      seen.push(...page.items.map((i) => i.id));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen.length).toBeGreaterThanOrEqual(5);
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

  it("refuses to acknowledge an insight nothing raises any more", async () => {
    const outcome = await executeInsights({
      action: "ack",
      projectId: "PVT_1",
      insightId: "stalled_item:#999",
    } as never);

    expect(outcome).toMatchObject({ ok: false, code: "INSIGHT_NOT_FOUND" });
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
    expect(await executeInsights({ action: "unsnooze", insightId: "x" } as never)).toMatchObject({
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
