import { describe, expect, it } from "vitest";
import { assessSprintLoad } from "../../../../domain/briefs";
import { BriefService } from "../../../../services/briefs/BriefService";
import { ago, DAY, item, NOW, snapshot } from "../insights/snapshotFixture";

const ref = (id: string) => ({
  iterationId: id,
  title: id,
  startDate: "2026-02-01",
  durationDays: 14,
});
const iterations = [
  { id: "done1", title: "S1", startDate: "2026-01-01", durationDays: 14, done: true },
  { id: "next", title: "S2", startDate: "2026-12-20", durationDays: 14, done: false },
];
const finished = (n: number, points: number) =>
  item({ number: n, state: "closed", points, closedAt: ago(DAY), sprint: ref("done1") });

const service = (items: ReturnType<typeof item>[]) =>
  new BriefService({
    snapshots: { take: async () => snapshot({ items, iterations }) },
    now: () => NOW,
  });

describe("assessSprintLoad", () => {
  it("is not overcommitted without any capacity basis", () => {
    expect(assessSprintLoad({ unit: "items", velocityHistory: [], committed: 50 })).toMatchObject({
      capacity: null,
      isOvercommitted: false,
      by: 0,
    });
  });
});

describe("BriefService.sprintLoad", () => {
  it("counts the sprint's items plus the ones just moved in against average velocity", async () => {
    const items = [
      finished(1, 8),
      item({ number: 10, points: 5, sprint: ref("next") }),
      item({ number: 11, points: 5 }),
    ];
    // The snapshot has not seen #11 move yet: it is counted from `moved`.
    const load = await service(items).sprintLoad("PVT_1", "next", { issueNumbers: [11] });
    expect(load).toMatchObject({
      unit: "points",
      capacity: 8,
      committed: 10,
      isOvercommitted: true,
      by: 2,
    });
  });

  it("is within capacity when the work fits", async () => {
    const items = [finished(1, 8), item({ number: 10, points: 5, sprint: ref("next") })];
    const load = await service(items).sprintLoad("PVT_1", "next");
    expect(load).toMatchObject({ committed: 5, isOvercommitted: false, by: 0 });
  });

  it("resolves project item ids to issues", async () => {
    const items = [finished(1, 4), item({ number: 12, points: 9 })];
    const load = await service(items).sprintLoad("PVT_1", "next", { itemIds: ["PVTI_12"] });
    expect(load).toMatchObject({ committed: 9, isOvercommitted: true, by: 5 });
  });
});
