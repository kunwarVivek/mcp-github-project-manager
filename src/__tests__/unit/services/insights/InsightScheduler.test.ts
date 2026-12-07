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
    run: async () => current,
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
        return [insight("#1", 60)];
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

  it("is off when the interval is 0", () => {
    const scheduler = new InsightScheduler({
      run: async () => [],
      publish: async () => {},
      intervalMs: 0,
      logger,
    });
    expect(scheduler.start()).toBe(false);
  });
});
