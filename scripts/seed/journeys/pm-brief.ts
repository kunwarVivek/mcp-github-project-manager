import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  act,
  addToProject,
  arr,
  createIssue,
  dataOf,
  entity,
  int,
  rec,
  str,
  teardown,
} from "./support";
import {
  brief,
  buildScopeCreepProbe,
  caveatsOf,
  expectDecision,
  expectEnvelope,
  expectSendable,
  freshSnapshot,
  isoMs,
  lists,
  numbersOf,
  type ProbeFixture,
  pollBrief,
  type ScopeCreepProbe,
} from "./support-briefs";

const JOURNEY = "pm-brief";
const DAY_MS = 86_400_000;
const STAGES = ["drafted", "tasks_generated", "materialized", "in_progress", "done"];
const PROBLEMS = ["unprioritized", "unestimated", "stale", "orphaned"] as const;
const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function priorityRank(priority: unknown): number {
  const p = String(priority ?? "").toLowerCase();
  if (p in PRIORITY_RANK) return PRIORITY_RANK[p] as number;
  const m = /^p(\d)$/.exec(p);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function counts(b: Json): Record<(typeof PROBLEMS)[number], number> {
  const c = rec(b.counts, "counts");
  return {
    unprioritized: int(c.unprioritized, "counts.unprioritized"),
    unestimated: int(c.unestimated, "counts.unestimated"),
    stale: int(c.stale, "counts.stale"),
    orphaned: int(c.orphaned, "counts.orphaned"),
  };
}

/** The PRD funnel row of issue `number`, once the funnel lists it. */
function prdRow(b: Json, number: number): Json | undefined {
  return arr(b.prds, "prds")
    .map((p, i) => rec(p, `prds[${i}]`))
    .find((p) => p.number === number);
}

/**
 * Role: product manager. The morning questions: what changed since yesterday (standup), is the
 * sprint going to land and what holds it up (sprint health), is the backlog fit to plan from
 * (backlog health), where is each PRD on its way to done (prd funnel) and can we cut the
 * release (release readiness).
 *
 * Each answer is judged against a situation the journey builds and therefore knows: three items
 * added to the running sprint after it started, one of them blocking the other two; two orphan
 * backlog items; a PRD taken from drafted to done; a PR that has not been reviewed.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown", "sprints"],
  // Counts are judged against a before/after of the whole board and the running sprint's scope and
  // goal are changed: no other lane may touch the project meanwhile.
  serial: true,
  tiers: ["smoke", "full"],
  estimatePoints: 300,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const sprint = need(ctx.shared, "sprints.current");
    const tight = need(ctx.shared, "slip.tight");
    const overdue = need(ctx.shared, "slip.overdue");
    const mvp = need(ctx.shared, "milestones.mvp");
    const prd = need(ctx.shared, "work.prd");
    const fixtures: ProbeFixture[] = [];
    const issues: number[] = [];
    let originalGoal = "";
    let goalChanged = false;
    let base: Record<(typeof PROBLEMS)[number], number> | undefined;
    let baseTotal = 0;
    let creep: ScopeCreepProbe | undefined;

    try {
      const built = await j.step(
        "setup: sprint scope that arrived late (one root blocker holding two items) and two items attached to nothing",
        async () => {
          await freshSnapshot(ctx);
          const before = await brief(ctx, "backlog_health");
          base = counts(before);
          baseTotal = int(before.total, "backlog_health.total");

          creep = await buildScopeCreepProbe(ctx, JOURNEY, sprint.id);
          fixtures.push(creep);
          const orphanIssues = [];
          for (const step of ["a", "b"]) {
            orphanIssues.push(
              await createIssue(
                ctx,
                JOURNEY,
                `orphan-${step}`,
                `Backlog idea ${step.toUpperCase()}`,
                "An item with no priority, no estimate and no milestone, sprint or parent.",
                ["task"]
              )
            );
          }
          await addToProject(ctx, JOURNEY, orphanIssues);
          issues.push(...orphanIssues.map((i) => i.number));
          return true;
        },
        { critical: true }
      );
      if (!built || creep === undefined || base === undefined) return;
      const probe = creep;
      const baseline = base;

      // ---- standup ---------------------------------------------------------------------
      await j.step(
        "Decision: what changed since yesterday - shipped, newly blocked, in review, and the decision waiting on the PM",
        async () => {
          const b = await pollBrief(
            ctx,
            "standup lists the late scope as newly blocked",
            "standup",
            {},
            (x) => probe.blocked.every((n) => lists(x.newlyBlocked, n, "newlyBlocked"))
          );
          expectEnvelope(j, b, "standup", projectId);
          const sinceMs = isoMs(b.since, "standup.since");
          j.expect(sinceMs <= Date.now(), "the window starts in the past");
          if (caveatsOf(b).some((c) => /last 24 hours/.test(c))) {
            j.expect(
              Math.abs(Date.now() - DAY_MS - sinceMs) < 5 * 60 * 1000,
              "without an earlier recorded day the window is the last 24 hours"
            );
          }
          // Shipped lists the newest closures first, capped with a caveat: in a full run the
          // fixture closed at the start falls past the cap.
          const shippedCapped = caveatsOf(b).some((c) => /^Shipped: \d+ of \d+ are listed/.test(c));
          for (const closed of tight.closed) {
            j.expect(
              lists(b.shipped, closed, "shipped") || shippedCapped,
              `#${closed} was closed after the window opened: it shipped`
            );
          }
          j.expect(
            !lists(b.newlyBlocked, probe.root, "newlyBlocked"),
            "the root blocker is not blocked: only what it holds up is"
          );
          // One issue, one section: shipped work is no longer blocked, at risk or in review.
          const shipped = new Set(numbersOf(b.shipped, "shipped"));
          for (const section of ["newlyBlocked", "newRisks", "inReview"]) {
            for (const n of numbersOf(b[section], section)) {
              j.expect(!shipped.has(n), `#${n} shipped, so it is not also in ${section}`);
            }
          }
          for (const section of [
            "shipped",
            "newlyBlocked",
            "newRisks",
            "resolvedRisks",
            "inReview",
          ]) {
            const nums = numbersOf(b[section], section);
            j.equal(new Set(nums).size, nums.length, `${section} lists an issue once`);
            for (const r of arr(b[section], section)) {
              const ref = rec(r, `${section} ref`);
              str(ref.title, `${section}.title`);
              str(ref.url, `${section}.url`);
            }
          }
          const decisions = arr(b.decisionsNeeded, "decisionsNeeded").map((d, i) =>
            rec(d, `decisionsNeeded[${i}]`)
          );
          const growth = decisions.find((d) => String(d.question).includes(sprint.title));
          j.expect(
            growth !== undefined,
            `the sprint that grew is a decision for the PM: ${JSON.stringify(decisions.map((d) => d.question))}`
          );
          await expectDecision(ctx, j, growth as Json, "standup scope decision");
          await expectSendable(ctx, j, b.nextActions, "pm", "standup");
        }
      );

      // ---- sprint health ---------------------------------------------------------------
      await j.step(
        "Decision: will the sprint land - what is blocked, unclaimed or idle, who holds it up, and the goal it serves",
        async () => {
          const projectIdArg = { projectId };
          const status = dataOf(
            await act(ctx, "manage_sprints", { action: "get_current", ...projectIdArg }),
            "get_current"
          );
          originalGoal = typeof status.description === "string" ? status.description : "";
          const goal = `Ship instant refunds to 5% of customers (pm-brief ${ctx.runId})`;
          await act(ctx, "manage_sprints", {
            action: "update",
            projectId,
            sprintId: sprint.id,
            description: goal,
          });
          goalChanged = true;
          const b = await pollBrief(
            ctx,
            "sprint_health carries the goal and the late items",
            "sprint_health",
            { sprintId: sprint.id },
            (x) => {
              const h = rec(x.health, "health");
              return (
                h.goal === goal &&
                numbersOf(rec(h.groups, "groups").blocked, "groups.blocked").includes(
                  probe.blocked[0] as number
                )
              );
            }
          );
          expectEnvelope(j, b, "sprint_health", projectId);
          const health = rec(b.health, "health");
          j.equal(health.goal, goal, "the sprint's goal is on its health brief");
          j.equal(
            rec(health.sprint, "sprint").id,
            sprint.id,
            "the brief judged the running sprint"
          );
          j.expect(
            ["on_track", "at_risk", "off_track", "done", "unknown"].includes(
              String(health.verdict)
            ),
            "the sprint has a verdict"
          );
          j.expect(
            typeof health.scopeAdded !== "number" || health.scopeAdded >= 3,
            `scope added after the start counts the three late items, got ${String(health.scopeAdded)}`
          );

          const groups = rec(health.groups, "groups");
          const names = ["blocked", "unclaimed", "inReview", "idle", "inProgress"];
          const seen = new Map<number, string>();
          for (const name of names) {
            for (const item of arr(groups[name], `groups.${name}`)) {
              const it = rec(item, `groups.${name} item`);
              const n = int(it.number, `groups.${name}.number`);
              j.expect(!seen.has(n), `#${n} is in ${seen.get(n)} and ${name}: one group per item`);
              seen.set(n, name);
              j.expect(Number(it.ageHours) >= 0, `#${n} has an age`);
            }
          }
          j.equal(seen.get(probe.root), "unclaimed", "the unowned root blocker is unclaimed");
          for (const n of probe.blocked) {
            j.equal(seen.get(n), "blocked", `#${n} waits on the root blocker`);
          }
          const blockedRow = arr(groups.blocked, "groups.blocked")
            .map((r) => rec(r, "blocked item"))
            .find((r) => r.number === probe.blocked[0]);
          j.expect(
            String(blockedRow?.reason ?? "").includes(`#${probe.root}`),
            `the reason names the root blocker #${probe.root}: ${String(blockedRow?.reason)}`
          );

          const causes = arr(health.blockedByCause, "blockedByCause").map((c, i) =>
            rec(c, `blockedByCause[${i}]`)
          );
          const cause = causes.find((c) => c.cause === "dependency" && c.root === `#${probe.root}`);
          j.expect(
            cause !== undefined,
            `blocked work is grouped by its root cause #${probe.root}: ${JSON.stringify(causes.map((c) => [c.cause, c.root]))}`
          );
          const held = numbersOf(cause?.blocked, "blockedByCause.blocked");
          for (const n of probe.blocked)
            j.expect(held.includes(n), `#${n} is held by #${probe.root}`);
          const sizes = causes.map((c) => arr(c.blocked, "blocked").length);
          j.equal(
            sizes,
            [...sizes].sort((a, b) => b - a),
            "the biggest cause comes first"
          );
          await expectSendable(ctx, j, b.nextActions, "pm", "sprint_health");
        }
      );

      // ---- backlog ---------------------------------------------------------------------
      await j.step(
        "Decision: is the backlog fit to plan from - counts match the items just added, the worst offenders are named",
        async () => {
          const b = await pollBrief(
            ctx,
            "backlog_health reflects the five new items",
            "backlog_health",
            {},
            (x) => int(x.total, "total") >= baseTotal + 5
          );
          expectEnvelope(j, b, "backlog_health", projectId);
          const now = counts(b);
          // Five items arrived with no priority and no estimate; two of them are attached to nothing.
          j.equal(int(b.total, "total"), baseTotal + 5, "the backlog grew by the five fixtures");
          j.equal(
            now.unprioritized - baseline.unprioritized,
            5,
            "five more items have no priority"
          );
          j.equal(now.unestimated - baseline.unestimated, 5, "five more items have no estimate");
          j.equal(
            now.orphaned - baseline.orphaned,
            2,
            "two more items belong to nothing (the late scope is in the sprint)"
          );
          j.equal(now.stale, baseline.stale, "nothing new is stale");
          const top = rec(b.top, "top");
          for (const problem of PROBLEMS) {
            const refs = arr(top[problem], `top.${problem}`);
            j.equal(
              refs.length,
              Math.min(5, now[problem]),
              `top.${problem} lists up to five of ${now[problem]}`
            );
            for (const r of refs) str(rec(r, `top.${problem} ref`).url, `top.${problem}.url`);
          }
          await expectSendable(ctx, j, b.nextActions, "pm", "backlog_health");
        }
      );

      // ---- release readiness -----------------------------------------------------------
      await j.step(
        "Decision: can we cut the release - the nearest-due milestone is blocked at the scope gate, naming every open item",
        async () => {
          const b = await pollBrief(
            ctx,
            "release_readiness",
            "release_readiness",
            {},
            (x) => rec(x.readiness, "readiness").milestone !== undefined
          );
          expectEnvelope(j, b, "release_readiness", projectId);
          const r = rec(b.readiness, "readiness");
          j.equal(
            r.milestone,
            tight.milestone.title,
            "no milestone named: the nearest-due one is judged and named"
          );
          j.expect(
            caveatsOf(b).some((c) => c.includes("nearest-due")),
            "the caveats say a milestone was chosen for the caller"
          );
          const complete = rec(b.snapshot, "snapshot").complete === true;
          if (complete) j.equal(r.verdict, "blocked", "five open items block the release");
          j.equal(r.ready, r.verdict === "ready", "ready means verdict ready, nothing else");
          const gates = new Map(
            arr(r.gates, "gates").map((g) => [String(rec(g, "gate").gate), rec(g, "gate")])
          );
          j.equal(
            [...gates.keys()].sort(),
            ["ci", "notes", "review", "scope"],
            "four gates: scope, ci, review, notes"
          );
          // Notes depend on the repository's releases (a draft release counts), which other runs
          // share: the gate is judged, whichever way it goes.
          j.expect(
            ["pass", "fail"].includes(String(gates.get("notes")?.status)),
            `the notes gate is judged: ${JSON.stringify(gates.get("notes"))}`
          );
          const scope = gates.get("scope") as Json;
          j.equal(scope.status, "fail", "open issues fail the scope gate");
          const refs = arr(scope.blockers, "scope.blockers").map((x) => rec(x, "blocker"));
          j.expect(refs.length <= 5, "a gate lists at most five blockers");
          for (const n of tight.open) {
            j.expect(
              refs.some((x) => String(x.ref) === `#${n}`),
              `open item #${n} blocks the scope gate`
            );
          }
          j.equal(
            scope.more,
            Math.max(0, tight.open.length - refs.length),
            "more counts what is not listed"
          );
          // Oldest first among equal priorities.
          for (let i = 1; i < refs.length; i++) {
            const prev = refs[i - 1] as Json;
            const cur = refs[i] as Json;
            const pr = priorityRank(prev.priority);
            const cr = priorityRank(cur.priority);
            j.expect(
              pr < cr || (pr === cr && Number(prev.ageHours ?? 0) >= Number(cur.ageHours ?? 0)),
              `blockers go by priority, then age: ${JSON.stringify([prev.ref, cur.ref])}`
            );
          }
          if (complete) {
            j.equal(gates.get("ci")?.status, "pass", "no PR is red");
            j.equal(gates.get("review")?.status, "pass", "no PR waits for a review");
          }
          await expectSendable(ctx, j, b.nextActions, "pm", "release_readiness");

          const named = await brief(ctx, "release_readiness", {
            milestone: overdue.milestone.number,
          });
          j.equal(
            rec(named.readiness, "readiness").milestone,
            overdue.milestone.title,
            "an explicit milestone is judged"
          );
          const overdueScope = arr(
            rec(arr(rec(named.readiness, "readiness").gates, "gates")[0], "gate").blockers,
            "blockers"
          );
          j.expect(
            overdueScope.length >= overdue.issues.length,
            "the overdue milestone's open items block it"
          );

          // More open items than a gate lists: the first five, the rest counted.
          const metrics = await entity(ctx, "manage_milestones", {
            action: "get_metrics",
            milestoneId: String(mvp.number),
          });
          const mvpBrief = await brief(ctx, "release_readiness", { milestone: mvp.number });
          const mvpScope = rec(
            arr(rec(mvpBrief.readiness, "readiness").gates, "gates").find(
              (g) => rec(g, "gate").gate === "scope"
            ),
            "scope gate"
          );
          const open = int(metrics.openIssues, "openIssues");
          if (open > 5) {
            j.equal(arr(mvpScope.blockers, "blockers").length, 5, "a gate lists its top five");
            j.expect(
              Number(mvpScope.more) >= open - 5,
              `the rest are counted: ${String(mvpScope.more)} for ${open} open`
            );
          }
        }
      );

      await j.step(
        "Decision: a PR nobody reviewed holds the release - the review gate names it and recommends the review",
        async () => {
          const target = tight.open[0] as number;
          const pr = await openPullRequest(ctx, JOURNEY, target, "unreviewed");
          const b = await pollBrief(
            ctx,
            "review gate fails on the open PR",
            "release_readiness",
            {},
            (x) =>
              arr(rec(x.readiness, "readiness").gates, "gates").some(
                (g) => rec(g, "gate").gate === "review" && rec(g, "gate").status === "fail"
              )
          );
          const review = rec(
            arr(rec(b.readiness, "readiness").gates, "gates").find(
              (g) => rec(g, "gate").gate === "review"
            ),
            "review gate"
          );
          const blockers = arr(review.blockers, "review.blockers").map((x) => rec(x, "blocker"));
          const mine = blockers.find((x) => x.ref === `#${pr.prNumber}`);
          j.expect(
            mine !== undefined,
            `PR #${pr.prNumber} blocks the review gate: ${JSON.stringify(blockers.map((x) => x.ref))}`
          );
          j.expect(
            /no approving review/.test(String(mine?.reason)),
            `the reason says why: ${String(mine?.reason)}`
          );
          const next = rec(mine?.next, "blocker.next");
          j.equal(next.tool, "manage_prs", "the call that fixes it reads the PR's reviews");
          await expectSendable(
            ctx,
            j,
            b.nextActions,
            "pm",
            "release_readiness with an unreviewed PR"
          );
        }
      );

      // ---- PRD funnel ------------------------------------------------------------------
      await j.step(
        "Decision: where is each PRD - drafted with no tasks, materialized once it has some, done when they are all closed",
        async () => {
          const draft = await createIssue(
            ctx,
            JOURNEY,
            "prd-drafted",
            "PRD: Refund disputes",
            "A PRD with no task list yet.",
            ["prd"]
          );
          issues.push(draft.number);
          const first = await pollBrief(
            ctx,
            "prd_funnel lists the draft",
            "prd_funnel",
            {},
            (x) => prdRow(x, draft.number) !== undefined
          );
          expectEnvelope(j, first, "prd_funnel", projectId);
          const row = prdRow(first, draft.number) as Json;
          j.equal(row.stage, "drafted", "a PRD with no tasks is drafted");
          j.equal(rec(row.tasks, "tasks").total, 0, "and has no tasks");

          const seedRow = prdRow(first, prd.number);
          j.expect(seedRow !== undefined, "the seed's PRD is in the funnel");
          j.expect(
            ["materialized", "in_progress", "done"].includes(String(seedRow?.stage)),
            `a PRD with tasks is past drafted, got ${String(seedRow?.stage)}`
          );
          j.expect(Number(rec(seedRow?.tasks, "tasks").total) >= 1, "the seed's PRD has tasks");
          const ranks = arr(first.prds, "prds").map((p) =>
            STAGES.indexOf(String(rec(p, "prd").stage))
          );
          j.equal(
            ranks,
            [...ranks].sort((a, b) => a - b),
            "the stuck PRDs come first: earliest stage first"
          );
          const draftNext = arr(first.nextActions, "nextActions").map((n) => rec(n, "next"));
          j.expect(
            draftNext.some((n) => String(rec(n.args, "args").issueId) === String(draft.number)),
            "the brief recommends reading the PRD that has no tasks"
          );
          await expectSendable(ctx, j, first.nextActions, "pm", "prd_funnel");

          const task = await createIssue(
            ctx,
            JOURNEY,
            "prd-task",
            "Task: dispute intake form",
            "The only task of the dispute PRD.",
            ["task"]
          );
          issues.push(task.number);
          await act(ctx, "manage_issues", {
            action: "add_sub_issue",
            parentIssueNumber: draft.number,
            subIssueNumber: task.number,
          });
          const planned = await pollBrief(
            ctx,
            "prd_funnel sees the task",
            "prd_funnel",
            {},
            (x) => prdRow(x, draft.number)?.stage === "materialized"
          );
          const plannedTasks = rec(prdRow(planned, draft.number)?.tasks, "tasks");
          j.equal(
            [plannedTasks.total, plannedTasks.open, plannedTasks.closed],
            [1, 1, 0],
            "one open task, none started"
          );

          await addToProject(ctx, JOURNEY, [task]);
          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(task.number),
            status: "closed",
          });
          const done = await pollBrief(
            ctx,
            "prd_funnel sees the task closed",
            "prd_funnel",
            {},
            (x) => prdRow(x, draft.number)?.stage === "done"
          );
          const doneTasks = rec(prdRow(done, draft.number)?.tasks, "tasks");
          j.equal(
            [doneTasks.total, doneTasks.open, doneTasks.closed],
            [1, 0, 1],
            "every task closed: the PRD is done"
          );
        }
      );
    } finally {
      await j.step("teardown: fixtures removed, sprint goal restored", async () => {
        for (const fixture of fixtures.reverse()) await fixture.cleanup().catch(() => undefined);
        await teardown(ctx, [], [], issues);
        if (goalChanged) {
          await act(ctx, "manage_sprints", {
            action: "update",
            projectId,
            sprintId: sprint.id,
            description: originalGoal,
          }).catch(() => undefined);
        }
      });
    }
  },
});
