import { describe, expect, it, vi } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import type { Insight } from "../../../../domain/insights/types";
import {
  historyFilePath,
  RegistryHistoryStore,
} from "../../../../infrastructure/history/RegistryHistoryStore";
import { HistoryScheduler } from "../../../../services/history/HistoryScheduler";
import { HistoryService } from "../../../../services/history/HistoryService";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const PROJECT = "PVT_kwDOA1";
const DAY = 86_400_000;

type Item = ProjectSnapshot["items"][number];

function item(number: number, now: Date, over: Partial<Item> = {}): Item {
  return {
    itemId: `PVTI_${number}`,
    number,
    nodeId: `I_${number}`,
    title: `Item ${number}`,
    url: `https://github.com/o/r/issues/${number}`,
    state: "open",
    labels: [],
    assignees: [],
    createdAt: new Date(now.getTime() - 5 * DAY).toISOString(),
    updatedAt: now.toISOString(),
    rejectionCount: 0,
    blockedBy: [],
    fields: {},
    ...over,
  } as Item;
}

function snapshot(now: Date): ProjectSnapshot {
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: PROJECT,
      title: "P",
      repo: { owner: "o", repo: "r" },
      takenAt: now.toISOString(),
      graphqlCost: 1,
      pages: 1,
      truncation: { items: true, notes: ["capped"] },
      totals: { items: 6, pullRequests: 1, milestones: 1 },
    },
    items: [
      item(1, now, { status: "Todo", milestoneNumber: 1 }),
      item(2, now, { status: "In Progress", milestoneNumber: 1 }),
      item(3, now, { status: "Todo", blockedBy: [{ number: 9, state: "open" }] }),
      item(4, now, { status: "In Review", agentStatus: "review" }),
      item(5, now, { state: "closed", closedAt: hoursAgo(1), milestoneNumber: 1 }),
      item(6, now, { state: "closed", closedAt: hoursAgo(30), milestoneNumber: 1 }),
    ],
    milestones: [
      {
        number: 1,
        title: "v1",
        state: "open",
        openIssues: 2,
        closedIssues: 2,
        dueOn: new Date(now.getTime() + 20 * DAY).toISOString(),
      },
    ],
    iterations: [
      {
        id: "it1",
        title: "S1",
        startDate: hoursAgo(24 * 2).slice(0, 10),
        durationDays: 4,
        done: false,
      },
    ],
    pullRequests: [
      {
        number: 7,
        title: "pr",
        url: "u",
        state: "merged",
        isDraft: false,
        createdAt: hoursAgo(10),
        updatedAt: hoursAgo(1),
        reviewDecision: "approved",
        ciState: "success",
      },
    ],
    agents: [
      {
        id: "root",
        name: "root",
        status: "idle",
        budget: { used: 40, total: 100, ownerId: "root" },
      },
      {
        id: "child",
        name: "child",
        status: "idle",
        parentId: "root",
        budget: { used: 40, total: 100, ownerId: "root" },
      },
    ],
    platform: { claimDrift: {} },
  });
}

const insight: Insight = {
  id: "stalled_item:issue:#1",
  family: "flow_blockers",
  type: "stalled_item",
  severity: "high",
  score: 70,
  headline: "Issue #1 stalled for 9d",
  evidence: [],
  subject: { kind: "issue", ref: "#1" },
  relatedSubjects: [],
  roles: ["pm"],
  next: [{ tool: "manage_issues", args: { action: "get" }, effect: "read", reason: "Read" }],
  firstSeenAt: "2026-12-10T08:00:00.000Z",
};

function setup(start = "2026-12-10T08:00:00Z") {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  let now = new Date(start);
  const take = vi.fn(async () => snapshot(now));
  const listAll = vi.fn(async () => [insight]);
  const store = new RegistryHistoryStore(fake.asFactory(), {
    sleep: async () => {},
    ensureBranch: async () => {},
  });
  const service = new HistoryService({
    snapshots: { take },
    insights: { listAll },
    store,
    now: () => now,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
  });
  return {
    fake,
    service,
    take,
    listAll,
    store,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
  };
}

const path = (day: string) => historyFilePath(PROJECT, day);
const lines = (fake: FakeGitHub, day: string) =>
  (fake.fileText(AGENT_REGISTRY_BRANCH, path(day)) ?? "").split("\n").filter(Boolean);

describe("HistoryService.buildDigest", () => {
  it("derives counts, milestone forecast, sprint, budgets per owner, insights and truncation", async () => {
    const { service, take, listAll } = setup();
    const d = await service.buildDigest(PROJECT);

    expect(take).toHaveBeenCalledTimes(1);
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(d.day).toBe("2026-12-10");
    expect(d.truncated).toBe(true);
    expect(d.counts).toEqual({
      open: 4,
      closed: 2,
      inProgress: 1,
      inReview: 1,
      blocked: 1,
      ready: 1,
    });
    expect(d.closedToday).toBe(1);
    expect(d.mergedPrsToday).toBe(1);
    expect(d.milestones).toHaveLength(1);
    expect(d.milestones[0]).toMatchObject({ number: 1, open: 2, closed: 2 });
    expect(d.milestones[0]?.forecastAt).toBeDefined();
    expect(d.sprint).toMatchObject({ id: "it1", scope: 0, remaining: 0 });
    expect(d.sprint?.elapsedFraction).toBeCloseTo(0.5833, 3);
    expect(d.budgets).toEqual([{ ownerId: "root", usedTokens: 40, totalTokens: 100 }]);
    expect(d.insights).toEqual([
      { id: "stalled_item:issue:#1", type: "stalled_item", severity: "high", score: 70 },
    ]);
    expect(d.cycleP50Hours).toBeGreaterThan(0);
  });
});

describe("HistoryService.recordToday", () => {
  it("writes one commit for two ticks of the same day", async () => {
    const { fake, service, take } = setup();
    expect((await service.recordToday(PROJECT)).status).toBe("recorded");
    const commits = fake.commitCount(AGENT_REGISTRY_BRANCH);
    const reads = take.mock.calls.length;

    expect((await service.recordToday(PROJECT)).status).toBe("exists");
    expect(fake.commitCount(AGENT_REGISTRY_BRANCH)).toBe(commits);
    expect(take.mock.calls.length).toBe(reads);
    expect(lines(fake, "2026-12-10")).toHaveLength(1);
  });

  it("upserts today's line when the digest changed and the line is stale, leaving past days byte-identical", async () => {
    const { fake, service, take, setNow } = setup();
    await service.recordToday(PROJECT);
    setNow("2026-12-11T08:00:00Z");
    await service.recordToday(PROJECT);
    const yesterday = lines(fake, "2026-12-10")[0];

    // Within the rewrite interval: skipped without reading the project.
    setNow("2026-12-11T08:05:00Z");
    const reads = take.mock.calls.length;
    expect((await service.recordToday(PROJECT)).status).toBe("exists");
    expect(take.mock.calls.length).toBe(reads);

    // Stale line, unchanged digest: read, but nothing written.
    setNow("2026-12-11T10:00:00Z");
    const commits = fake.commitCount(AGENT_REGISTRY_BRANCH);
    take.mockResolvedValueOnce(snapshot(new Date("2026-12-11T08:00:00Z")));
    expect((await service.recordToday(PROJECT)).status).toBe("exists");
    expect(fake.commitCount(AGENT_REGISTRY_BRANCH)).toBe(commits);

    // Stale line, changed digest: today's line is replaced.
    setNow("2026-12-11T12:00:00Z");
    const changed = snapshot(new Date("2026-12-11T12:00:00Z"));
    changed.items = changed.items.filter((i) => i.number !== 2);
    take.mockResolvedValueOnce(changed);
    expect((await service.recordToday(PROJECT)).status).toBe("recorded");

    const after = lines(fake, "2026-12-10");
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(yesterday);
    const today = JSON.parse(after[1] as string);
    expect(today.day).toBe("2026-12-11");
    expect(today.generatedAt).toBe("2026-12-11T12:00:00.000Z");
    expect(today.counts.inProgress).toBe(0);
  });

  it("a new day appends a new line and series returns the days ascending", async () => {
    const { fake, service, setNow } = setup();
    await service.recordToday(PROJECT);
    setNow("2026-12-12T08:00:00Z");
    await service.recordToday(PROJECT);
    setNow("2026-12-11T09:00:00Z");
    await service.recordToday(PROJECT);

    expect(lines(fake, "2026-12-10").map((l) => JSON.parse(l).day)).toEqual([
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
    ]);
    setNow("2026-12-12T20:00:00Z");
    expect((await service.series(PROJECT, 30)).map((d) => d.day)).toEqual([
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
    ]);
    expect((await service.series(PROJECT, 2)).map((d) => d.day)).toEqual([
      "2026-12-11",
      "2026-12-12",
    ]);
  });

  it("never throws: a failed snapshot read is reported and retried by the next call", async () => {
    const { fake, service, take } = setup();
    take.mockRejectedValueOnce(new Error("rate limited"));
    expect(await service.recordToday(PROJECT)).toEqual({ status: "failed", error: "rate limited" });
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, path("2026-12-10"))).toBeUndefined();
    expect((await service.recordToday(PROJECT)).status).toBe("recorded");
  });

  it("concurrent calls share one attempt", async () => {
    const { service, take } = setup();
    await Promise.all([service.recordToday(PROJECT), service.recordToday(PROJECT)]);
    expect(take).toHaveBeenCalledTimes(1);
  });

  it("ensureToday reads the branch once, then answers from memory", async () => {
    const { fake, service } = setup();
    expect((await service.ensureToday(PROJECT)).status).toBe("recorded");
    const reads = fake.contentWrites.length;
    expect((await service.ensureToday(PROJECT)).status).toBe("exists");
    expect(fake.contentWrites.length).toBe(reads);
  });
});

describe("HistoryScheduler", () => {
  it("is disabled at interval 0 and schedules nothing", () => {
    const record = vi.fn();
    const s = new HistoryScheduler({ record, projectId: PROJECT, intervalMs: 0 });
    expect(s.enabled).toBe(false);
    expect(s.start()).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });

  it("ticks immediately and on the interval, and stops", async () => {
    vi.useFakeTimers();
    try {
      const record = vi.fn(async () => ({ status: "exists" as const }));
      const s = new HistoryScheduler({ record, projectId: PROJECT, intervalMs: 1000 });
      expect(s.start()).toBe(true);
      expect(s.start()).toBe(false);
      await vi.advanceTimersByTimeAsync(2500);
      expect(record).toHaveBeenCalledTimes(3);
      expect(record).toHaveBeenCalledWith(PROJECT);
      s.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(record).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rejecting recorder is contained", async () => {
    const record = vi.fn(async () => {
      throw new Error("boom");
    });
    const s = new HistoryScheduler({
      record,
      projectId: PROJECT,
      intervalMs: 1000,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    });
    expect(await s.tick()).toEqual({ status: "failed", error: "boom" });
  });
});
