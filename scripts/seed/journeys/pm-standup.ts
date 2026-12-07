import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { arr, isClosedStatus, num, rec, str, stringList } from "./read-helpers";

/**
 * PM, 9 a.m.: "what needs my attention today". The PM decides what to unblock,
 * which milestone to escalate, who gets the unowned high-priority work and
 * whether the sprint is on course.
 */
export const journey = defineJourney({
  name: "pm-standup",
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown", "sprints"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const chain = need(ctx.shared, "work.blockedChain");
    const mvp = need(ctx.shared, "milestones.mvp");
    const ga = need(ctx.shared, "milestones.ga");
    const projectId = need(ctx.shared, "project.id");
    const runTag = need(ctx.shared, "labels.runTag");
    const now = new Date();

    await j.step(
      "Decision: which blocker to unblock first - the chain's root is visible",
      async () => {
        j.expect(
          chain.length >= 2,
          `seeded blocked chain has ${chain.length} issues, need at least 2`
        );
        // Walk blocked_by from the most-blocked issue; every hop must name the previous issue.
        for (let i = chain.length - 1; i >= 1; i--) {
          const { data } = await ctx.client.call("manage_issues", {
            action: "list_dependencies",
            issueId: String(chain[i]),
            dependencyDirection: "blocked_by",
          });
          const blockers = arr(data, `blocked_by of #${chain[i]}`, "dependencies", "items").map(
            (d) => num(d, "blockingIssueNumber", `blocker of #${chain[i]}`)
          );
          j.expect(
            blockers.includes(chain[i - 1]),
            `#${chain[i]} should list #${chain[i - 1]} as its blocker, got [${blockers.join(", ")}]`
          );
        }
        // The agents domain may already have finished the chain's root (a
        // closed blocker is a resolved one). The issue to unblock first is the
        // earliest chain link still open; none of its blockers may be open.
        let frontier: number | undefined;
        for (const [i, number] of chain.entries()) {
          const { data: issue } = await ctx.client.call("manage_issues", {
            action: "get",
            issueId: String(number),
          });
          if (!isClosedStatus(rec(issue, `chain issue #${number}`).status)) {
            frontier = i;
            break;
          }
        }
        j.expect(
          frontier !== undefined,
          `every issue in the blocked chain [${chain.join(", ")}] is closed, so there is nothing to unblock`
        );
        const { data: frontierDeps } = await ctx.client.call("manage_issues", {
          action: "list_dependencies",
          issueId: String(chain[frontier as number]),
          dependencyDirection: "blocked_by",
        });
        const open = arr(
          frontierDeps,
          "blocked_by of the chain frontier",
          "dependencies",
          "items"
        ).filter((d) => d.state !== "CLOSED" && d.state !== "closed");
        j.equal(
          open.length,
          0,
          `#${chain[frontier as number]} is the first open issue in the chain, so it must have no open blocker`
        );
      }
    );

    await j.step(
      "Decision: what does the root blocker hold up - blocking edges agree",
      async () => {
        const { data } = await ctx.client.call("manage_issues", {
          action: "list_dependencies",
          issueId: String(chain[0]),
          dependencyDirection: "blocking",
        });
        const blocked = arr(data, "blocking of root", "dependencies", "items").map((d) =>
          num(d, "issueNumber", "blocking edge")
        );
        j.expect(
          blocked.includes(chain[1]),
          `root #${chain[0]} should be reported as blocking #${chain[1]}, got [${blocked.join(", ")}]`
        );
      }
    );

    const overdueWithWork: string[] = [];
    await j.step(
      "Decision: which milestone to escalate - overdue / at-risk is flagged consistently",
      async () => {
        const { data: overdueData } = await ctx.client.call("manage_milestones", {
          action: "get_overdue",
          limit: 50,
        });
        const { data: upcomingData } = await ctx.client.call("manage_milestones", {
          action: "get_upcoming",
          daysAhead: 30,
          limit: 50,
        });
        const overdue = arr(overdueData, "overdue milestones", "milestones").map((m) => m.title);
        const upcoming = arr(upcomingData, "upcoming milestones", "milestones").map((m) => m.title);

        for (const ref of [mvp, ga]) {
          const { data } = await ctx.client.call("manage_milestones", {
            action: "get_metrics",
            milestoneId: String(ref.number),
          });
          const m = rec(data, `metrics of ${ref.title}`);
          const total = num(m, "totalIssues", ref.title);
          const open = num(m, "openIssues", ref.title);
          const closed = num(m, "closedIssues", ref.title);
          j.equal(open + closed, total, `${ref.title}: open + closed must equal total`);
          const expectedPct = total === 0 ? 0 : Math.round((closed / total) * 100);
          j.expect(
            Math.abs(num(m, "completionPercentage", ref.title) - expectedPct) <= 1,
            `${ref.title}: completionPercentage ${String(m.completionPercentage)} != ${closed}/${total}`
          );
          const pastDue = new Date(ref.dueOn).getTime() < now.getTime() && m.status !== "closed";
          if (pastDue && open > 0) {
            j.expect(
              m.isOverdue === true,
              `${ref.title} is past its due date with open work but isOverdue=${String(m.isOverdue)}`
            );
            j.expect(
              overdue.includes(ref.title),
              `${ref.title} is overdue yet absent from get_overdue [${overdue.join(", ")}]`
            );
            overdueWithWork.push(ref.title);
          }
          if (m.isOverdue === true)
            j.expect(
              num(m, "daysOverdue", ref.title) >= 1,
              `${ref.title}: overdue without daysOverdue`
            );
          if (m.isAtRisk === true) {
            j.expect(
              overdue.includes(ref.title) || upcoming.includes(ref.title),
              `${ref.title} is at risk but neither overdue nor upcoming lists it`
            );
          }
        }
      }
    );

    await j.step("Decision: which overdue milestones the project board agrees on", async () => {
      const { data } = await ctx.client.call("analytics", { action: "project_summary", projectId });
      const s = rec(data, "project summary");
      j.equal(
        num(s, "openItems", "summary") + num(s, "closedItems", "summary"),
        num(s, "itemCount", "summary"),
        "summary: open + closed items must equal itemCount"
      );
      if (s.truncated !== true) {
        const flagged = arr(s.overdueMilestones, "overdueMilestones").map((m) => m.title);
        for (const title of overdueWithWork) {
          j.expect(
            flagged.includes(title),
            `${title} is overdue with open work but project_summary.overdueMilestones is [${flagged.join(", ")}]`
          );
        }
      }
    });

    await j.step("Decision: who gets the unowned high-priority work - it is findable", async () => {
      const { data } = await ctx.client.call("manage_issues", {
        action: "list",
        status: "open",
        assignee: "none",
        sort: "created",
        direction: "desc",
        limit: 100,
      });
      const issues = arr(data, "unassigned issues", "issues", "items");
      for (const issue of issues) {
        j.equal(
          stringList(issue.assignees).length,
          0,
          `#${String(issue.number)} is assigned but came back for assignee=none`
        );
      }
      const highUnowned = issues.filter((i) => {
        const labels = stringList(i.labels);
        return labels.includes(runTag) && labels.some((l) => /^priority[:/ -]?high$/i.test(l));
      });
      j.expect(
        highUnowned.length >= 1,
        `no open, unassigned, priority:high issue of run ${runTag} among ${issues.length} unassigned issues`
      );
    });

    await j.step("Decision: is the sprint on course - scope and progress add up", async () => {
      const { data } = await ctx.client.call("manage_sprints", {
        action: "get_current",
        projectId,
        includeIssues: true,
      });
      const sprint = rec(data, "current sprint");
      const sprintId = str(sprint, "id", "current sprint");
      const scope = Array.isArray(sprint.issues) ? (sprint.issues as unknown[]) : [];
      const details = Array.isArray(sprint.issueDetails)
        ? arr(sprint.issueDetails, "issueDetails")
        : [];
      j.expect(scope.length > 0, `current sprint ${sprintId} has no issues in scope`);
      j.equal(details.length, scope.length, "issueDetails must resolve every issue in scope");

      const { data: metricsData } = await pollUntil(
        "sprint metrics",
        () => ctx.client.call("manage_sprints", { action: "get_metrics", projectId, sprintId }),
        (r) => num(rec(r.data, "metrics"), "totalIssues", "metrics") === scope.length,
        { timeoutMs: 20_000 }
      );
      const metrics = rec(metricsData, "sprint metrics");
      const total = num(metrics, "totalIssues", "metrics");
      const completed = num(metrics, "completedIssues", "metrics");
      j.equal(
        completed + num(metrics, "remainingIssues", "metrics"),
        total,
        "completed + remaining must equal total"
      );
      j.equal(
        completed,
        details.filter((d) => isClosedStatus(d.status)).length,
        "completed must match the closed issues in scope"
      );
      const expectedPct = total === 0 ? 0 : Math.round((completed / total) * 100);
      j.expect(
        Math.abs(num(metrics, "completionPercentage", "metrics") - expectedPct) <= 1,
        `completionPercentage ${String(metrics.completionPercentage)} != ${completed}/${total}`
      );
    });
  },
});
