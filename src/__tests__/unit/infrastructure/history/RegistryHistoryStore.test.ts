import { describe, expect, it } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import type { DailyDigest } from "../../../../domain/history";
import {
  historyFilePath,
  projectKey,
  RegistryHistoryStore,
} from "../../../../infrastructure/history/RegistryHistoryStore";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const sleep = async () => {};

function digest(day: string, closedToday = 0, projectId = "PVT_kwDOA1"): DailyDigest {
  return {
    projectId,
    day,
    generatedAt: `${day}T12:00:00.000Z`,
    truncated: false,
    counts: { open: 5, closed: 1, inProgress: 0, inReview: 0, blocked: 0, ready: 2 },
    closedToday,
    mergedPrsToday: 0,
    milestones: [],
    budgets: [],
    insights: [],
  };
}

function setup() {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const store = () =>
    new RegistryHistoryStore(fake.asFactory(), { sleep, ensureBranch: async () => {} });
  return { fake, store };
}

const lines = (fake: FakeGitHub, path: string) =>
  (fake.fileText(AGENT_REGISTRY_BRANCH, path) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as DailyDigest);

describe("RegistryHistoryStore", () => {
  it("stores one line per day in the month file and reads a range back", async () => {
    const { fake, store } = setup();
    await store().upsertDay(digest("2026-12-02", 1));
    await store().upsertDay(digest("2026-12-01", 2));
    await store().upsertDay(digest("2027-01-03", 3));

    const path = historyFilePath("PVT_kwDOA1", "2026-12-02");
    expect(path).toBe("history/PVT_kwDOA1/2026-12.jsonl");
    expect(lines(fake, path).map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02"]);
    const range = await store().readRange("PVT_kwDOA1", "2026-12-02", "2027-01-31");
    expect(range.map((d) => d.day)).toEqual(["2026-12-02", "2027-01-03"]);
    expect(await store().readRange("PVT_kwDOA1", "2026-10-01", "2026-10-31")).toEqual([]);
  });

  it("an upsert replaces only that day's line and is idempotent", async () => {
    const { fake, store } = setup();
    const path = historyFilePath("PVT_kwDOA1", "2026-12-01");
    await store().upsertDay(digest("2026-12-01", 1));
    await store().upsertDay(digest("2026-12-02", 1));
    const pastLine = fake.fileText(AGENT_REGISTRY_BRANCH, path)?.split("\n")[0];

    await store().upsertDay(digest("2026-12-02", 9));
    expect(lines(fake, path).map((d) => d.closedToday)).toEqual([1, 9]);
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, path)?.split("\n")[0]).toBe(pastLine);

    const writes = fake.contentWrites.length;
    await store().upsertDay(digest("2026-12-02", 9));
    expect(fake.contentWrites.length).toBe(writes);
  });

  it("concurrent upserts of different days both survive the compare-and-swap", async () => {
    const { fake, store } = setup();
    await store().upsertDay(digest("2026-12-01"));
    fake.pauseWrites();
    const a = store().upsertDay(digest("2026-12-02", 2));
    const b = store().upsertDay(digest("2026-12-03", 3));
    await fake.waitForPendingWrites(2);
    fake.releaseOneWrite(0);
    fake.releaseOneWrite(0);
    await fake.waitForPendingWrites(1);
    fake.releaseWrites();
    await Promise.all([a, b]);

    const days = await store().readRange("PVT_kwDOA1", "2026-12-01", "2026-12-31");
    expect(days.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
  });

  it("keeps projects apart and maps unsafe node ids to distinct safe directory names", async () => {
    const { store } = setup();
    await store().upsertDay(digest("2026-12-01", 1, "PVT_a"));
    await store().upsertDay(digest("2026-12-01", 2, "PVT_b"));
    expect((await store().readRange("PVT_a", "2026-12-01", "2026-12-01"))[0]?.closedToday).toBe(1);

    expect(projectKey("a/b")).not.toBe(projectKey("a_b"));
    expect(projectKey("../x")).not.toMatch(/[./]/);
    expect(() => projectKey("")).toThrow();
  });
});
