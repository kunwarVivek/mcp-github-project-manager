import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { isClosedStatus, num, str, stringList } from "./read-helpers";
import {
  act,
  arr,
  checkNextActions,
  createIssue,
  dataOf,
  entity,
  expectRefusal,
  insightAbout,
  insightItems,
  listAll,
  listPage,
  ownInsights,
  parseNextActions,
  rec,
  str as text,
} from "./support";

const HEALTH_VERDICTS = ["on_track", "at_risk", "off_track", "done", "unknown"];
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** The digest of `insights list` for a role, with its envelope checked. */
async function digest(
  ctx: SeedContext,
  projectId: string,
  extra: Json = {}
): Promise<{ body: Json; items: Json[] }> {
  const body = await entity(ctx, "insights", { action: "list", projectId, ...extra });
  const items = arr(body.items, "digest.items").map((i, n) => rec(i, `digest.items[${n}]`));
  return { body, items };
}

/**
 * An insight that is safe to hide for good: about something only this run created. A folded
 * group has an id of its shape, shared by every run, so acking it would hide later runs' own.
 */
function isRunScoped(insight: Json): boolean {
  const subject = rec(insight.subject, "insight.subject");
  return insight.family !== "platform" && subject.kind !== "repo" && insight.group === undefined;
}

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
    const overdue = need(ctx.shared, "slip.overdue");
    const tight = need(ctx.shared, "slip.tight");
    const judged = [mvp, ga, overdue.milestone, tight.milestone];
    const projectId = need(ctx.shared, "project.id");
    const runTag = need(ctx.shared, "labels.runTag");
    const now = new Date();

    await j.step(
      "Decision: what needs me first - insights are ranked, evidenced and carry calls I can send",
      async () => {
        const { body, items } = await digest(ctx, projectId, { role: "pm" });
        j.equal(body.role, "pm", "the digest is for the PM");
        j.expect(
          items.length >= 1,
          "the PM has nothing to look at although the seed holds blocked and unowned work"
        );
        let last = 100;
        for (const insight of items) {
          const id = str(insight, "id", "insight");
          const score = num(insight, "score", id);
          j.expect(
            score <= last,
            `insights are ranked strongest first: ${id} scores ${score} after ${last}`
          );
          last = score;
          j.expect(
            insight.severity !== undefined && String(insight.severity) in SEVERITY_RANK,
            `${id}: unknown severity ${String(insight.severity)}`
          );
          j.expect(
            String(insight.headline).length > 0 && String(insight.headline).length <= 100,
            `${id}: headline must be 1-100 characters`
          );
          const evidence = arr(insight.evidence, `${id}.evidence`);
          j.expect(
            evidence.length >= 1 && evidence.length <= 3,
            `${id}: an insight carries 1-3 pieces of evidence, got ${evidence.length}`
          );
          for (const e of evidence) {
            j.expect(
              typeof rec(e, "evidence").metric === "string",
              `${id}: evidence names the metric it measured`
            );
          }
          arr(insight.relatedSubjects, `${id}.relatedSubjects`); // grouped subjects are always listed
          j.expect(
            stringList(insight.roles).includes("pm"),
            `${id}: shown to the PM but not addressed to the pm role`
          );
          j.expect(arr(insight.next, `${id}.next`).length >= 1, `${id}: offers no next call`);
        }
        j.expect(
          typeof rec(body.suppressed, "suppressed").count === "number",
          "what the digest hid is counted, never silent"
        );
        // Every recommended call is valid for the tool it targets, and the reads work when followed.
        for (const insight of ownInsights(ctx, items).slice(0, 3)) {
          await checkNextActions(
            ctx,
            parseNextActions(insight.next, `next of ${String(insight.id)}`),
            `insight ${String(insight.id)}`
          );
        }
        // Filters narrow the digest, they do not change what an insight is.
        const first = rec(items[0], "first insight");
        const typed = await digest(ctx, projectId, { role: "pm", types: [String(first.type)] });
        j.expect(
          typed.items.length >= 1 && typed.items.every((i) => i.type === first.type),
          `types:[${String(first.type)}] must return only that type`
        );
        const critical = await digest(ctx, projectId, { role: "pm", minSeverity: "critical" });
        j.expect(
          critical.items.every((i) => i.severity === "critical"),
          "minSeverity:critical must hide everything below critical"
        );
        j.expect(
          critical.items.length <= items.length,
          "raising the severity floor cannot add insights"
        );
      }
    );

    await j.step(
      "Decision: park one for later - snooze hides it, unsnooze brings it back",
      async () => {
        const { items } = await digest(ctx, projectId, { role: "pm", limit: 50 });
        const candidate = items.find(isRunScoped);
        j.expect(candidate !== undefined, "no run-scoped insight to snooze among the PM's digest");
        if (!candidate) return;
        const id = str(candidate, "id", "candidate insight");
        const until = new Date(Date.now() + 3_600_000).toISOString();
        const snoozed = await act(ctx, "insights", {
          action: "snooze",
          projectId,
          insightId: id,
          role: "pm",
          until,
          note: `seed ${ctx.runId}: parked during the standup journey`,
        });
        j.expect(
          snoozed.nextActions.some((n) => n.args.action === "unsnooze"),
          "a snooze offers the call that undoes it"
        );
        const hidden = await digest(ctx, projectId, { role: "pm", limit: 50 });
        j.expect(!hidden.items.some((i) => i.id === id), `snoozed insight ${id} is still listed`);
        const suppressed = rec(hidden.body.suppressed, "suppressed");
        j.expect(
          num(suppressed, "count", "suppressed") >= 1,
          "the snoozed insight is counted as suppressed"
        );

        const unsnoozed = dataOf(
          await act(ctx, "insights", { action: "unsnooze", projectId, insightId: id }),
          "unsnooze"
        );
        j.equal(unsnoozed.removed, true, "unsnooze reports it removed the snooze");
        const back = await digest(ctx, projectId, { role: "pm", limit: 50 });
        j.expect(
          back.items.some((i) => i.id === id),
          `unsnoozed insight ${id} did not come back`
        );
        // Unsnoozing what is not snoozed succeeds: the end state is the one asked for.
        await act(ctx, "insights", { action: "unsnooze", projectId, insightId: id });
      }
    );

    await j.step(
      "Decision: I have handled one - ack makes it disappear, an unknown id is refused",
      async () => {
        const { items } = await digest(ctx, projectId, { role: "pm", limit: 50 });
        const candidate = [...items].reverse().find(isRunScoped);
        j.expect(candidate !== undefined, "no run-scoped insight to acknowledge");
        if (!candidate) return;
        const id = str(candidate, "id", "candidate insight");
        const acked = dataOf(
          await act(ctx, "insights", {
            action: "ack",
            projectId,
            insightId: id,
            role: "pm",
            note: `seed ${ctx.runId}: handled`,
          }),
          "ack"
        );
        j.expect(isRecord(acked.ack), "ack returns the acknowledgement it recorded");
        const after = await digest(ctx, projectId, { role: "pm", limit: 50 });
        j.expect(
          !after.items.some((i) => i.id === id),
          `acknowledged insight ${id} is still listed`
        );
        j.expect(
          num(rec(after.body.suppressed, "suppressed"), "count", "suppressed") >= 1,
          "the acknowledged insight is counted as suppressed"
        );
        await expectRefusal(
          ctx,
          "insights",
          { action: "ack", projectId, insightId: "no-such-insight", role: "pm" },
          "INSIGHT_NOT_FOUND"
        );
      }
    );

    await j.step(
      "Decision: which blocker to unblock first - the chain's root is visible",
      async () => {
        j.expect(
          chain.length >= 2,
          `seeded blocked chain has ${chain.length} issues, need at least 2`
        );
        // Walk blocked_by from the most-blocked issue; every hop must name the previous issue.
        for (let i = chain.length - 1; i >= 1; i--) {
          const { items } = await listAll(ctx, "manage_issues", {
            action: "list_dependencies",
            issueId: String(chain[i]),
            dependencyDirection: "blocked_by",
            view: "detail",
          });
          const blockers = items.map((d) =>
            num(d, "blockingIssueNumber", `blocker of #${chain[i]}`)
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
          const issue = await entity(ctx, "manage_issues", {
            action: "get",
            issueId: String(number),
          });
          if (!isClosedStatus(issue.status)) {
            frontier = i;
            break;
          }
        }
        j.expect(
          frontier !== undefined,
          `every issue in the blocked chain [${chain.join(", ")}] is closed, so there is nothing to unblock`
        );
        const { items: frontierDeps } = await listAll(ctx, "manage_issues", {
          action: "list_dependencies",
          issueId: String(chain[frontier as number]),
          dependencyDirection: "blocked_by",
          view: "detail",
        });
        const open = frontierDeps.filter((d) => d.state !== "CLOSED" && d.state !== "closed");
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
        const { items } = await listAll(ctx, "manage_issues", {
          action: "list_dependencies",
          issueId: String(chain[0]),
          dependencyDirection: "blocking",
          view: "detail",
        });
        const blocked = items.map((d) => num(d, "issueNumber", "blocking edge"));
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
        // Every page: the repository holds milestones of earlier runs, so one page can miss ours.
        const overdueList = (
          await listAll(ctx, "manage_milestones", { action: "get_overdue", limit: 50 })
        ).items.map((m) => m.title);
        const upcoming = (
          await listAll(ctx, "manage_milestones", {
            action: "get_upcoming",
            daysAhead: 30,
            limit: 50,
          })
        ).items.map((m) => m.title);

        for (const ref of judged) {
          const m = await entity(ctx, "manage_milestones", {
            action: "get_metrics",
            milestoneId: String(ref.number),
          });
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
              overdueList.includes(ref.title),
              `${ref.title} is overdue yet absent from get_overdue [${overdueList.join(", ")}]`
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
              overdueList.includes(ref.title) || upcoming.includes(ref.title),
              `${ref.title} is at risk but neither overdue nor upcoming lists it`
            );
          }
        }

        // The fixtures decide: the overdue milestone must be found overdue with work, the tight
        // one upcoming and not overdue. Nothing here passes on an empty world.
        j.expect(
          overdueWithWork.includes(overdue.milestone.title),
          `the milestone due ${overdue.milestone.dueOn} with ${overdue.issues.length} open issues must be flagged overdue-with-work, flagged: [${overdueWithWork.join(", ")}]`
        );
        j.expect(
          !overdueWithWork.includes(tight.milestone.title) &&
            !overdueList.includes(tight.milestone.title),
          `${tight.milestone.title} is due in the future and must not be listed overdue`
        );
        j.expect(
          upcoming.includes(tight.milestone.title),
          `${tight.milestone.title} is due within 30 days and must be listed upcoming`
        );

        // Escalation: the PM's digest raises the overdue milestone, names it in the first call.
        const raised = await pollUntil(
          "pm digest raises the overdue milestone",
          () => insightItems(ctx, projectId, { role: "pm", types: ["milestone_at_risk"] }),
          (found) =>
            insightAbout(found, "milestone_at_risk", String(overdue.milestone.number)) !==
            undefined,
          { timeoutMs: 30_000 }
        );
        const escalate = rec(
          insightAbout(raised, "milestone_at_risk", String(overdue.milestone.number)),
          "escalation insight"
        );
        const first = parseNextActions(escalate.next, "escalation next")[0];
        j.equal(
          first?.tool,
          "manage_milestones",
          "the escalation's first call inspects the milestone"
        );
        j.equal(
          first?.args.milestoneId,
          String(overdue.milestone.number),
          "the escalation's first call names the overdue milestone"
        );
      }
    );

    await j.step(
      "Decision: will the milestones land - the health forecast agrees with the counts",
      async () => {
        const brief = await pollUntil(
          "milestone_health sees the tight milestone's throughput",
          () => entity(ctx, "analytics", { action: "milestone_health", projectId }),
          (b) =>
            arr(b.milestones, "milestones").some((m) => {
              const h = rec(m, "health");
              return (
                rec(h.milestone, "milestone").number === tight.milestone.number &&
                h.throughputPerDay !== undefined
              );
            }),
          { timeoutMs: 45_000 }
        );
        j.expect(typeof brief.generatedAt === "string", "the brief says when it was made");
        // The milestone's throughput comes from its board items, which lag the fixture's writes.
        const snapshot = rec(brief.snapshot, "brief.snapshot");
        j.equal(
          typeof snapshot.complete,
          "boolean",
          "the brief says whether its read was complete"
        );
        const milestones = arr(brief.milestones, "milestones").map((m, i) =>
          rec(m, `milestones[${i}]`)
        );
        for (const ref of judged) {
          const health = milestones.find((m) => rec(m.milestone, "milestone").title === ref.title);
          j.expect(health !== undefined, `${ref.title} is open but missing from milestone_health`);
          if (!health) continue;
          j.expect(
            HEALTH_VERDICTS.includes(String(health.verdict)),
            `${ref.title}: unknown verdict ${String(health.verdict)}`
          );
          j.expect(String(health.rationale).length > 0, `${ref.title}: a verdict always says why`);
          // The fixtures' truth, not just "some verdict": both slipping milestones are off_track.
          if (ref.number === overdue.milestone.number) {
            j.equal(health.verdict, "off_track", `${ref.title} is past due with open issues`);
            j.expect(
              typeof health.daysOverdue === "number" && health.daysOverdue >= 3,
              `${ref.title}: daysOverdue >= 3, got ${String(health.daysOverdue)}`
            );
          }
          if (ref.number === tight.milestone.number) {
            j.equal(
              health.verdict,
              "off_track",
              `${ref.title}: ${tight.open.length} open at the board's pace cannot finish by ${ref.dueOn}`
            );
            j.expect(
              typeof health.projectedFinish === "string" &&
                Date.parse(health.projectedFinish) > Date.parse(ref.dueOn),
              `${ref.title}: the projected finish ${String(health.projectedFinish)} must lie past the due date`
            );
          }
          const metrics = await entity(ctx, "manage_milestones", {
            action: "get_metrics",
            milestoneId: String(ref.number),
          });
          const progress = rec(health.progress, "progress");
          j.equal(
            progress.open,
            num(metrics, "openIssues", ref.title),
            `${ref.title}: health and metrics agree on open items`
          );
          j.equal(
            progress.closed,
            num(metrics, "closedIssues", ref.title),
            `${ref.title}: health and metrics agree on closed items`
          );
          j.expect(
            health.daysRemaining !== undefined || health.daysOverdue !== undefined,
            `${ref.title} has a due date, so the brief says how many days remain or are overdue`
          );
        }
        await checkNextActions(
          ctx,
          parseNextActions(brief.nextActions, "milestone_health nextActions"),
          "milestone_health"
        );
      }
    );

    await j.step("Decision: which overdue milestones the project board agrees on", async () => {
      const s = await entity(ctx, "analytics", { action: "project_summary", projectId });
      j.equal(
        num(s, "openItems", "summary") + num(s, "closedItems", "summary"),
        num(s, "itemCount", "summary"),
        "summary: open + closed items must equal itemCount"
      );
      j.expect(
        overdueWithWork.length >= 1,
        "the escalation step found no overdue milestone with work: the fixture is missing"
      );
      if (s.truncated !== true) {
        const flagged = arr(s.overdueMilestones, "overdueMilestones").map(
          (m) => rec(m, "milestone").title
        );
        for (const title of overdueWithWork) {
          j.expect(
            flagged.includes(title),
            `${title} is overdue with open work but project_summary.overdueMilestones is [${flagged.join(", ")}]`
          );
        }
      }
    });

    await j.step("Decision: who gets the unowned high-priority work - it is findable", async () => {
      // Its own fixture: the run's other priority:high issues may already be closed or claimed by
      // the time this runs (the smoke tier delivers its only one).
      const staged = await createIssue(
        ctx,
        "pm-standup",
        "unowned-high",
        "Unowned high-priority work",
        "An open, unassigned priority:high issue the PM has to hand out.",
        ["priority:high"]
      );
      const page = listPage(
        (
          await ctx.client.call("manage_issues", {
            action: "list",
            status: "open",
            assignee: "none",
            sort: "created",
            direction: "desc",
            limit: 100,
          })
        ).data,
        "unassigned issues"
      );
      for (const issue of page.items) {
        j.equal(
          stringList(issue.assignees).length,
          0,
          `#${String(issue.number)} is assigned but came back for assignee=none`
        );
      }
      const found = page.items.find((i) => i.number === staged.number);
      j.expect(
        found !== undefined,
        `#${staged.number} (open, unassigned, priority:high) is not among the ${page.items.length} newest unassigned issues`
      );
      const labels = stringList(found?.labels);
      j.expect(
        labels.includes(runTag) && labels.some((l) => /^priority[:/ -]?high$/i.test(l)),
        `#${staged.number} lists its labels: [${labels.join(", ")}]`
      );
    });

    await j.step("Decision: is the sprint on course - scope and progress add up", async () => {
      const sprint = dataOf(
        await act(ctx, "manage_sprints", { action: "get_current", projectId, includeIssues: true }),
        "current sprint"
      );
      const sprintId = text(sprint.id, "current sprint id");
      const scope = Array.isArray(sprint.issues) ? sprint.issues : [];
      const details = Array.isArray(sprint.issueDetails)
        ? arr(sprint.issueDetails, "issueDetails").map((d, i) => rec(d, `issueDetails[${i}]`))
        : [];
      j.expect(scope.length > 0, `current sprint ${sprintId} has no issues in scope`);
      j.equal(details.length, scope.length, "issueDetails must resolve every issue in scope");

      const metrics = await pollUntil(
        "sprint metrics",
        () => entity(ctx, "manage_sprints", { action: "get_metrics", projectId, sprintId }),
        (m) => m.totalIssues === scope.length,
        { timeoutMs: 20_000 }
      );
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

      // The health brief judges the same sprint and its numbers agree with the metrics above.
      const brief = await entity(ctx, "analytics", {
        action: "sprint_health",
        projectId,
        sprintId,
      });
      const health = rec(brief.health, "sprint health");
      j.equal(
        rec(health.sprint, "health.sprint").id,
        sprintId,
        "sprint_health judges the sprint asked for"
      );
      j.expect(
        HEALTH_VERDICTS.includes(String(health.verdict)),
        `unknown sprint verdict ${String(health.verdict)}`
      );
      j.expect(String(health.rationale).length > 0, "a sprint verdict says why");
      j.equal(
        num(health, "completed", "health") + num(health, "remaining", "health"),
        num(health, "scope", "health"),
        "sprint_health: completed + remaining must equal scope"
      );
      if (health.unit === "items") {
        j.equal(
          health.scope,
          total,
          "sprint_health scope (items) agrees with the sprint metrics total"
        );
        j.equal(
          health.completed,
          completed,
          "sprint_health completed agrees with the sprint metrics"
        );
      }
      await checkNextActions(
        ctx,
        parseNextActions(brief.nextActions, "sprint_health nextActions"),
        "sprint_health"
      );
    });
  },
});
