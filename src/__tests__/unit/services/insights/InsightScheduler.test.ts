import { describe, expect, it, vi } from "vitest";
import type { Insight } from "../../../../domain/insights/types";
import {
  type InsightPushEvent,
  InsightScheduler,
} from "../../../../services/insights/InsightScheduler";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function insight(ref: string, score: number): Insight {
  return {
    id: `stuck_issue:issue:${ref}`,
    family: "flow",
    type: "stuck_issue",
    severity: "medium",
    score,
    headline: `Issue ${ref} is stuck`,
    evidence: [],
    subject: { kind: "issue", ref },
    relatedSubjects: [],
    roles: ["em"],
    next: [{ tool: "manage_issues", args: { action: "get" }, why: "look" }],
    firstSeenAt: "2026-03-01T00:00:00.000Z",
  } as unknown as Insight;
}

function setup(initial: Insight[]) {
  let current = initial;
  const published: InsightPushEvent[] = [];
  const publish = vi.fn(async (e: InsightPushEvent) => {
    published.push(e);
  });
  const scheduler = new InsightScheduler({
    run: async () => ({ insights: current, complete: true }),
    publish,
    intervalMs: 1000,
    logger,
  });
  return {
    scheduler,
    published,
    publish,
    set: (next: Insight[]) => {
      current = next;
    },
  };
}

describe("InsightScheduler", () => {
  it("announces a new insight once, then stays silent while it is unchanged", async () => {
    const s = setup([insight("#1", 60)]);
    expect((await s.scheduler.tick()).raised).toEqual(["stuck_issue:issue:#1"]);
    expect((await s.scheduler.tick()).raised).toEqual([]);
    expect((await s.scheduler.tick()).worsened).toEqual([]);
    expect(s.published.map((e) => e.kind)).toEqual(["insight.raised"]);
  });

  it("announces worsening only when it crosses the resurface delta, from the announced baseline", async () => {
    const s = setup([insight("#1", 40)]);
    await s.scheduler.tick();
    s.set([insight("#1", 55)]); // +15: not material
    await s.scheduler.tick();
    s.set([insight("#1", 62)]); // +22 from the announced 40: worsened
    const tick = await s.scheduler.tick();
    expect(tick.worsened).toEqual(["stuck_issue:issue:#1"]);
    expect(s.published.at(-1)).toMatchObject({ kind: "insight.worsened", previousScore: 40 });
    s.set([insight("#1", 70)]); // +8 from the new baseline 62: silent
    expect((await s.scheduler.tick()).worsened).toEqual([]);
  });

  it("announces a recurrence as new once the insight disappeared", async () => {
    const s = setup([insight("#1", 60)]);
    await s.scheduler.tick();
    s.set([]);
    await s.scheduler.tick();
    s.set([insight("#1", 60)]);
    expect((await s.scheduler.tick()).raised).toEqual(["stuck_issue:issue:#1"]);
  });

  it("tells subscribers an announced insight resolved, once, with what it was", async () => {
    const s = setup([insight("#1", 60)]);
    await s.scheduler.tick();
    s.set([]);
    const tick = await s.scheduler.tick();
    expect(tick.resolved).toEqual(["stuck_issue:issue:#1"]);
    expect(s.published.at(-1)).toMatchObject({
      kind: "insight.resolved",
      insightId: "stuck_issue:issue:#1",
      previousScore: 60,
      insight: { subject: { ref: "#1" }, roles: ["em"] },
    });
    expect((await s.scheduler.tick()).resolved).toEqual([]);
    expect(s.published.filter((e) => e.kind === "insight.resolved")).toHaveLength(1);
  });

  it("retries a resolution whose event could not be published", async () => {
    const s = setup([insight("#1", 60)]);
    await s.scheduler.tick();
    s.set([]);
    s.publish.mockRejectedValueOnce(new Error("store down"));
    const first = await s.scheduler.tick();
    expect(first.failed).toEqual(["stuck_issue:issue:#1"]);
    expect(first.resolved).toEqual([]);
    expect((await s.scheduler.tick()).resolved).toEqual(["stuck_issue:issue:#1"]);
  });

  it("retries an insight whose event could not be published", async () => {
    const s = setup([insight("#1", 60), insight("#2", 60)]);
    s.publish.mockRejectedValueOnce(new Error("store down"));
    const first = await s.scheduler.tick();
    expect(first.failed).toEqual(["stuck_issue:issue:#1"]);
    expect(first.raised).toEqual(["stuck_issue:issue:#2"]);
    const second = await s.scheduler.tick();
    expect(second.raised).toEqual(["stuck_issue:issue:#1"]);
  });

  it("keeps its state when computing insights fails", async () => {
    let fail = false;
    const publish = vi.fn(async () => {});
    const scheduler = new InsightScheduler({
      run: async () => {
        if (fail) throw new Error("GitHub 502");
        return { insights: [insight("#1", 60)], complete: true };
      },
      publish,
      intervalMs: 1000,
      logger,
    });
    await scheduler.tick();
    fail = true;
    expect((await scheduler.tick()).skipped).toBe("run-failed");
    fail = false;
    expect((await scheduler.tick()).raised).toEqual([]); // not re-announced
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("an incomplete run resolves nothing and keeps the baseline", async () => {
    let feed: { insights: Insight[]; complete: boolean } = {
      insights: [insight("#1", 60)],
      complete: true,
    };
    const published: InsightPushEvent[] = [];
    const scheduler = new InsightScheduler({
      run: async () => feed,
      publish: async (e) => {
        published.push(e);
      },
      intervalMs: 1000,
      logger,
    });
    expect((await scheduler.tick()).raised).toEqual(["stuck_issue:issue:#1"]);
    feed = { insights: [], complete: false };
    expect((await scheduler.tick()).resolved).toEqual([]);
    feed = { insights: [insight("#1", 60)], complete: true };
    expect((await scheduler.tick()).raised).toEqual([]);
    expect(published.map((e) => e.kind)).toEqual(["insight.raised"]);
  });

  it("is off when the interval is 0", () => {
    const scheduler = new InsightScheduler({
      run: async () => ({ insights: [], complete: true }),
      publish: async () => {},
      intervalMs: 0,
      logger,
    });
    expect(scheduler.start()).toBe(false);
  });
});

describe("InsightScheduler severity gate", () => {
  const at = (ref: string, severity: Insight["severity"], score: number): Insight => ({
    ...insight(ref, score),
    severity,
  });

  it("announces only insights at or above the floor, and never announces weaker ones as resolved", async () => {
    let current = [at("#1", "critical", 90), at("#2", "high", 60), at("#3", "medium", 40)];
    const published: InsightPushEvent[] = [];
    const scheduler = new InsightScheduler({
      run: async () => ({ insights: current, complete: true }),
      publish: async (e) => {
        published.push(e);
      },
      intervalMs: 1000,
      minSeverity: "high",
      logger,
    });

    const first = await scheduler.tick();
    expect(first.raised.sort()).toEqual(["stuck_issue:issue:#1", "stuck_issue:issue:#2"]);

    // The medium one clears: it was never announced, so nothing resolves for it.
    current = [at("#1", "critical", 90), at("#2", "high", 60)];
    expect((await scheduler.tick()).resolved).toEqual([]);

    // A high one that drops below the floor reads as resolved to subscribers.
    current = [at("#1", "critical", 90), at("#2", "medium", 40)];
    expect((await scheduler.tick()).resolved).toEqual(["stuck_issue:issue:#2"]);
    expect(published.map((e) => e.kind)).toEqual([
      "insight.raised",
      "insight.raised",
      "insight.resolved",
    ]);
  });

  it("announces everything when no floor is set", async () => {
    const s = setup([at("#1", "low", 10)]);
    expect((await s.scheduler.tick()).raised).toEqual(["stuck_issue:issue:#1"]);
  });
});

describe("InsightScheduler persisted baseline", () => {
  function durable(initial: Insight[], stored: Record<string, number> = {}) {
    const port = {
      stored: { ...stored },
      failLoad: false,
      async load() {
        if (this.failLoad) throw new Error("registry branch unreachable");
        return { ...this.stored };
      },
      async save(scores: Record<string, number>) {
        this.stored = { ...scores };
      },
    };
    const published: InsightPushEvent[] = [];
    const make = () =>
      new InsightScheduler({
        run: async () => ({ insights: initial, complete: true }),
        publish: async (e) => {
          published.push(e);
        },
        baseline: port,
        intervalMs: 1000,
        logger,
      });
    return { port, published, make };
  }

  it("a restart with the same insight set publishes nothing", async () => {
    const d = durable([insight("#1", 60), insight("#2", 70)]);
    const first = d.make();
    expect((await first.tick()).raised).toHaveLength(2);

    const restarted = d.make(); // new process, same registry branch
    const result = await restarted.tick();
    expect(result.raised).toEqual([]);
    expect(result.worsened).toEqual([]);
    expect(d.published).toHaveLength(2);
  });

  it("still announces what is genuinely new after a restart", async () => {
    const d = durable([insight("#1", 60)], { "stuck_issue:issue:#9": 50 });
    const result = await d.make().tick();
    expect(result.raised).toEqual(["stuck_issue:issue:#1"]);
    // the resolved #9 is announced (by id only: this process never saw it) and forgotten
    expect(result.resolved).toEqual(["stuck_issue:issue:#9"]);
    expect(d.published.find((e) => e.kind === "insight.resolved")).toEqual({
      kind: "insight.resolved",
      insightId: "stuck_issue:issue:#9",
      previousScore: 50,
    });
    expect(d.port.stored).toEqual({ "stuck_issue:issue:#1": 60 });
  });

  it("does not announce against an unreadable baseline (that would re-announce everything)", async () => {
    const d = durable([insight("#1", 60)], { "stuck_issue:issue:#1": 60 });
    d.port.failLoad = true;
    const scheduler = d.make();
    expect((await scheduler.tick()).skipped).toBe("baseline-unreadable");
    expect(d.published).toEqual([]);
    d.port.failLoad = false;
    const recovered = await scheduler.tick();
    expect(recovered.skipped).toBeUndefined();
    expect(recovered.raised).toEqual([]);
  });
});
