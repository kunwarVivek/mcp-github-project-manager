import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { arr, num, rec, str } from "./read-helpers";

/**
 * PM planning the next sprint: "how much can the team take, and does the sprint
 * hold exactly what I put in it?"
 */
export const journey = defineJourney({
  name: "pm-sprint-planning",
  role: "pm",
  needsDomains: ["preflight", "project", "work-breakdown", "sprints"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const tasks = need(ctx.shared, "work.tasks");
    let velocityBasis: number | null = null;

    await j.step("Decision: how fast has the team been - velocity is readable", async () => {
      const { data } = await ctx.client.call("analytics", {
        action: "sprint_velocity",
        projectId,
        lastN: 6,
      });
      const v = rec(data, "sprint velocity");
      j.expect(
        v.unit === "items" || v.unit === "points",
        `velocity unit should be items|points, got ${String(v.unit)}`
      );
      const iterations = arr(v.iterations, "velocity iterations");
      j.expect(
        iterations.length >= 1,
        "velocity reports no iterations although the project has sprints"
      );
      for (const it of iterations) {
        const title = str(it, "title", "iteration");
        j.expect(
          num(it, "completedItems", title) <= num(it, "committedItems", title),
          `${title}: completed items exceed committed items`
        );
        j.expect(
          num(it, "completedPoints", title) <= num(it, "committedPoints", title),
          `${title}: completed points exceed committed points`
        );
      }
      if (iterations.some((it) => it.inProgress === false)) {
        j.expect(
          typeof v.averageCompleted === "number",
          "a finished iteration exists but averageCompleted is not a number"
        );
      }
      velocityBasis =
        typeof v.averageCompleted === "number" && v.averageCompleted > 0
          ? v.averageCompleted
          : null;
    });

    await j.step("Decision: how much to commit - capacity reflects who is available", async () => {
      const velocity = velocityBasis ?? 20;
      const capacity = async (secondMemberAvailability: number) => {
        const { data } = await ctx.client.call("ai_plan", {
          action: "calculate_capacity",
          velocity,
          sprintDurationDays: 14,
          teamMembers: [
            { name: "Engineer A", availabilityPercent: 100 },
            { name: "Engineer B", availabilityPercent: secondMemberAvailability },
          ],
        });
        return rec(data, "capacity");
      };
      const full = await capacity(100);
      const reduced = await capacity(50);
      for (const [label, c] of [
        ["full", full],
        ["reduced", reduced],
      ] as const) {
        const total = num(c, "totalPoints", label);
        const load = num(c, "recommendedLoad", label);
        j.expect(total > 0, `${label} capacity: totalPoints should be positive, got ${total}`);
        j.expect(
          load > 0 && load <= total,
          `${label} capacity: recommendedLoad ${load} must be in (0, ${total}]`
        );
        j.equal(
          num(rec(c.teamAvailability, "teamAvailability"), "memberCount", label),
          2,
          `${label}: member count`
        );
      }
      const fullAvail = num(
        rec(full.teamAvailability, "teamAvailability"),
        "totalAvailability",
        "full"
      );
      const reducedAvail = num(
        rec(reduced.teamAvailability, "teamAvailability"),
        "totalAvailability",
        "reduced"
      );
      j.expect(
        reducedAvail < fullAvail,
        `half availability must lower team availability (${reducedAvail} vs ${fullAvail})`
      );
      j.atMost(
        num(reduced, "totalPoints", "reduced"),
        num(full, "totalPoints", "full"),
        "reduced availability must not raise capacity"
      );
    });

    const currentIssueNumbers = async (): Promise<{
      sprintId: string;
      numbers: number[];
      count: number;
    }> => {
      const { data } = await ctx.client.call("manage_sprints", {
        action: "get_current",
        projectId,
        includeIssues: true,
      });
      const sprint = rec(data, "current sprint");
      const details = Array.isArray(sprint.issueDetails)
        ? arr(sprint.issueDetails, "issueDetails")
        : [];
      return {
        sprintId: str(sprint, "id", "current sprint"),
        numbers: details.map((d) => num(d, "number", "sprint issue")),
        count: Array.isArray(sprint.issues) ? sprint.issues.length : 0,
      };
    };

    let target: { sprintId: string; nodeId: string; number: number; baseCount: number } | undefined;
    await j.step("Decision: add one story to the sprint - the sprint holds it", async () => {
      const before = await currentIssueNumbers();
      const candidate = tasks.find(
        (t) => t.nodeId && t.itemId && !before.numbers.includes(t.number)
      );
      j.expect(
        candidate !== undefined && candidate.nodeId !== undefined,
        "no seeded task outside the current sprint to add (needs nodeId and itemId)"
      );
      if (!candidate?.nodeId) return;
      target = {
        sprintId: before.sprintId,
        nodeId: candidate.nodeId,
        number: candidate.number,
        baseCount: before.count,
      };
      const { data } = await ctx.client.call("manage_sprints", {
        action: "add_issues",
        projectId,
        sprintId: before.sprintId,
        issueIds: [candidate.nodeId],
      });
      const result = rec(data, "add_issues");
      j.equal(
        num(result, "addedIssues", "add_issues"),
        1,
        "add_issues should add exactly one issue"
      );
      j.equal(
        result.success,
        true,
        `add_issues reported failures: ${JSON.stringify(result.failed)}`
      );
      const after = await pollUntil("sprint contains added issue", currentIssueNumbers, (s) =>
        s.numbers.includes(candidate.number)
      );
      j.equal(after.count, before.count + 1, "sprint scope should grow by exactly one");
      const { data: m } = await ctx.client.call("manage_sprints", {
        action: "get_metrics",
        projectId,
        sprintId: before.sprintId,
      });
      j.equal(
        num(rec(m, "metrics"), "totalIssues", "metrics"),
        before.count + 1,
        "sprint metrics total after add"
      );
    });

    await j.step("Decision: take it back out - the sprint returns to its prior scope", async () => {
      j.expect(target !== undefined, "nothing was added, so nothing to remove");
      if (!target) return;
      const { number, nodeId, sprintId, baseCount } = target;
      await ctx.client.call("manage_sprints", {
        action: "remove_issues",
        projectId,
        sprintId,
        issueIds: [nodeId],
      });
      const after = await pollUntil(
        "sprint no longer contains issue",
        currentIssueNumbers,
        (s) => !s.numbers.includes(number)
      );
      j.equal(after.count, baseCount, "sprint scope should return to its original size");
      const { data: m } = await ctx.client.call("manage_sprints", {
        action: "get_metrics",
        projectId,
        sprintId,
      });
      j.equal(
        num(rec(m, "metrics"), "totalIssues", "metrics"),
        baseCount,
        "sprint metrics total after remove"
      );
    });

    // Leave the shared sprint as it was found even when an assertion above failed.
    await j.step("Cleanup: sprint scope restored", async () => {
      if (!target) return;
      const now = await currentIssueNumbers();
      if (now.numbers.includes(target.number)) {
        await ctx.client.call("manage_sprints", {
          action: "remove_issues",
          projectId,
          sprintId: target.sprintId,
          issueIds: [target.nodeId],
        });
      }
    });
  },
});
