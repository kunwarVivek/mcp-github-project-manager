import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { arr, entity, insightAbout, insightItems, rec, str } from "./support";
import {
  brief,
  buildReleaseUnlikelyProbe,
  buildScopeCreepProbe,
  caveatsOf,
  DAY_MS,
  expectDecision,
  expectEnvelope,
  expectSendable,
  freshSnapshot,
  isoMs,
  type ProbeFixture,
  pollBrief,
  type ReleaseUnlikelyProbe,
  type ScopeCreepProbe,
} from "./support-briefs";

const JOURNEY = "exec-brief";

/** The trend deltas a day-one history can honestly offer: none. */
const DELTAS = ["throughput", "open", "cycleP50Hours", "tokensUsed"];

/**
 * Role: executive. Three questions, answered without reading a dashboard: is the release on
 * track, what does it cost and when does the money run out, and which decisions are waiting on me.
 *
 * The seed holds a known schedule (labels-milestones): a milestone due in five days whose open
 * scope cannot finish at the pace its board shows (off track), and one three days past due that
 * still has open work. This journey adds the two situations a good brief warns about BEFORE they
 * are a miss: a milestone whose forecast slips while a blocked chain holds half its scope
 * (`release_unlikely`), and a running sprint that grew after it started (`scope_creep`). Both
 * carry a decision for the exec; the brief must hand it over with options a person can act on.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "em",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown", "sprints"],
  // Adds and removes scope on the shared running sprint and one extra milestone: nothing else may
  // read the project's schedule while it does.
  serial: true,
  tiers: ["smoke", "full"],
  estimatePoints: 260,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const tight = need(ctx.shared, "slip.tight");
    const sprint = need(ctx.shared, "sprints.current");
    const fixtures: ProbeFixture[] = [];
    let releaseProbe: ReleaseUnlikelyProbe | undefined;
    let creepProbe: ScopeCreepProbe | undefined;

    try {
      await j.step(
        "Decision: is the release on track - the nearest-due milestone is off track, with reasons, a forecast and calls the exec can send",
        async () => {
          const b = await pollBrief(
            ctx,
            "exec_summary",
            "exec_summary",
            {},
            (x) => x.verdict !== undefined
          );
          expectEnvelope(j, b, "exec_summary", projectId);
          const complete = rec(b.snapshot, "snapshot").complete === true;
          j.equal(
            b.verdict,
            complete ? "off_track" : "unknown",
            complete
              ? "five open items, one closed, due in five days: the release is off track, not at risk"
              : "a capped read is unconfirmed, never a guess"
          );
          const headline = str(b.headline, "headline");
          j.expect(
            headline.includes(tight.milestone.title),
            `the headline names the release it judges "${tight.milestone.title}": ${headline}`
          );
          if (complete)
            j.expect(/off track/.test(headline), `the headline says off track: ${headline}`);

          const reasons = arr(b.reasons, "reasons").map(String);
          j.expect(
            reasons.length >= 1 && reasons.length <= 3,
            `1 to 3 reasons, got ${reasons.length}`
          );
          j.expect(
            reasons.some((r) => r.includes(tight.milestone.title)),
            `a reason names the milestone: ${JSON.stringify(reasons)}`
          );
          if (complete) {
            j.expect(
              reasons.some((r) => /past due with open work/.test(r)),
              `the milestone already past due with open work is a reason: ${JSON.stringify(reasons)}`
            );
          }

          const milestone = rec(b.milestone, "milestone");
          j.equal(
            milestone.number,
            tight.milestone.number,
            "the brief judged the nearest-due open milestone"
          );
          const dueMs = isoMs(milestone.dueOn, "milestone.dueOn");
          j.expect(
            Math.abs(dueMs - Date.parse(tight.milestone.dueOn)) < 2 * DAY_MS,
            `milestone.dueOn is the fixture's due date: ${String(milestone.dueOn)}`
          );
          if (complete) {
            const forecastMs = isoMs(milestone.forecastAt, "milestone.forecastAt");
            j.expect(forecastMs > dueMs, "the forecast lands after the due date");
            j.expect(
              typeof milestone.slipDays === "number" && milestone.slipDays > 0,
              `slipDays is positive for a late forecast, got ${String(milestone.slipDays)}`
            );
          }
          await expectSendable(ctx, j, b.nextActions, "exec", "exec_summary");
        }
      );

      await j.step(
        "Decision: what it costs - spend is the fleet's budget, and a projection never contradicts its own dates",
        async () => {
          const b = await brief(ctx, "exec_summary");
          const spend = rec(b.spend, "spend");
          const fleet = rec(
            rec(
              await entity(ctx, "agent_manage", { action: "fleet_budget", projectId }),
              "fleet_budget"
            ).fleet,
            "fleet"
          );
          j.equal(
            spend.usedTokens,
            fleet.usedTokens,
            "spend.usedTokens is the fleet's used tokens"
          );
          j.equal(
            spend.totalTokens,
            fleet.totalTokens,
            "spend.totalTokens is the fleet's total tokens"
          );
          const owners = arr(fleet.owners, "fleet.owners");
          if (owners.length === 0) {
            j.expect(
              caveatsOf(b).some((c) => /budget/i.test(c)),
              "with no budgeted agent the brief says spend is not measured"
            );
            j.expect(spend.burnPerDay === undefined, "no budget, no burn is invented");
            return;
          }
          const used = Number(spend.usedTokens);
          const total = Number(spend.totalTokens);
          j.expect(
            total >= used && total > 0,
            `a budget is not overspent without being exhausted: ${used}/${total}`
          );
          const burn = spend.burnPerDay;
          if (typeof burn === "number" && burn > 0 && used < total) {
            const exhaustion = isoMs(spend.projectedExhaustionAt, "spend.projectedExhaustionAt");
            j.expect(exhaustion > Date.now(), "the budget is projected to run out in the future");
            const milestone = rec(b.milestone, "milestone");
            if (typeof milestone.dueOn === "string") {
              j.equal(
                spend.runsOutBeforeDue,
                exhaustion < Date.parse(milestone.dueOn),
                "runsOutBeforeDue agrees with the projection and the due date"
              );
            }
          }
          if (typeof spend.costPerClosedItem === "number") {
            j.expect(spend.costPerClosedItem >= 0, "cost per closed item is not negative");
          }
        }
      );

      const fixturesBuilt = await j.step(
        "setup: a milestone whose forecast slips behind a blocked chain, and a running sprint that grew after it started",
        async () => {
          releaseProbe = await buildReleaseUnlikelyProbe(ctx, JOURNEY);
          fixtures.push(releaseProbe);
          creepProbe = await buildScopeCreepProbe(ctx, JOURNEY, sprint.id);
          fixtures.push(creepProbe);
          return true;
        },
        { critical: true }
      );
      if (!fixturesBuilt || releaseProbe === undefined || creepProbe === undefined) return;
      const release = releaseProbe;

      await j.step(
        "Decision: release_unlikely and scope_creep reach the exec before the miss, each with a decision",
        async () => {
          await freshSnapshot(ctx);
          const unlikely = await pollDigest(
            ctx,
            projectId,
            "release_unlikely",
            String(release.milestone.number)
          );
          j.expect(
            unlikely.roles !== undefined && String(unlikely.roles).includes("exec"),
            "release_unlikely is addressed to the exec"
          );
          j.expect(
            ["critical", "high", "medium"].includes(String(unlikely.severity)),
            "a warning that precedes the miss is not low severity"
          );
          const forecast = rec(unlikely.forecast, "release_unlikely.forecast");
          j.expect(
            Math.abs(
              isoMs(forecast.breachAt, "forecast.breachAt") - Date.parse(release.milestone.dueOn)
            ) <
              2 * DAY_MS,
            "the breach is forecast at the milestone's due date"
          );
          j.expect(
            isoMs(forecast.breachAt, "breachAt") > Date.now(),
            "the warning comes before the breach, not after"
          );
          await expectDecision(
            ctx,
            j,
            rec(unlikely.decision, "release_unlikely.decision"),
            "release_unlikely decision",
            {
              decideByNotAfter: Date.parse(release.milestone.dueOn),
            }
          );
          j.equal(
            String(rec(rec(unlikely.decision, "decision").owner, "owner").role),
            "exec",
            "the exec owns the release decision"
          );

          const growth = await pollDigest(ctx, projectId, "scope_creep", sprint.id);
          const decision = rec(growth.decision, "scope_creep.decision");
          await expectDecision(ctx, j, decision, "scope_creep decision");
          j.expect(
            String(growth.roles).includes("exec"),
            "scope_creep reaches the exec as well as the PM"
          );
        }
      );

      await j.step(
        "Decision: the exec brief hands over exactly the decisions waiting on the exec, with options",
        async () => {
          const b = await pollBrief(ctx, "exec_summary decisions", "exec_summary", {}, (x) =>
            arr(x.decisions, "decisions").some((d) =>
              String(rec(d, "decision").question).includes(release.milestone.title)
            )
          );
          const decisions = arr(b.decisions, "decisions").map((d, i) => rec(d, `decisions[${i}]`));
          const unlikely = decisions.find((d) =>
            String(d.question).includes(release.milestone.title)
          );
          j.expect(unlikely !== undefined, "the release decision is in the brief");
          const creepDecision = decisions.find((d) => String(d.question).includes(sprint.title));
          j.expect(
            creepDecision !== undefined,
            `the sprint scope decision is in the brief: ${JSON.stringify(decisions.map((d) => d.question))}`
          );
          for (const [i, d] of decisions.entries()) {
            await expectDecision(ctx, j, d, `exec_summary.decisions[${i}]`);
          }
          // The brief keeps the three strongest reasons. In a full run the fleet's burn adds an
          // at-risk spend reason, so three at-risk reasons can rank ahead of the decisions one;
          // the decisions themselves are judged above.
          const reasons = arr(b.reasons, "reasons").map(String);
          j.expect(
            reasons.some((r) => /waiting on an exec/.test(r)) || reasons.length === 3,
            `a reason says decisions wait on the exec while the reasons have room: ${JSON.stringify(reasons)}`
          );

          // Same truth: the brief's decisions are the exec digest's, in rank order.
          const digest = await insightItems(ctx, projectId, { role: "exec", limit: 20 });
          const fromDigest = digest.flatMap((i) =>
            i.decision === undefined || i.decision === null
              ? []
              : [String(rec(i.decision, "decision").question)]
          );
          j.equal(
            decisions.map((d) => String(d.question)),
            fromDigest,
            "exec_summary.decisions are the exec digest's decisions"
          );
        }
      );

      await j.step(
        "Decision: is it getting better - trends are honest on day one and never invent a delta",
        async () => {
          const day = await brief(ctx, "trends", { periodDays: 7 });
          expectEnvelope(j, day, "trends", projectId);
          j.equal(day.periodDays, 7, "the period asked for is the period answered");
          const series = arr(day.series, "series").map((p, i) => rec(p, `series[${i}]`));
          const deltas = rec(day.deltas, "deltas");
          for (const p of series) {
            j.expect(
              /^\d{4}-\d{2}-\d{2}$/.test(String(p.day)),
              `a point is a day: ${String(p.day)}`
            );
            j.expect(Number.isInteger(p.open) && Number(p.open) >= 0, "open is a count");
            j.expect(Number.isInteger(p.closed) && Number(p.closed) >= 0, "closed is a count");
          }
          const days = series.map((p) => String(p.day));
          j.equal(days, [...days].sort(), "the series is in day order");
          j.expect(new Set(days).size === days.length, "one point per day");
          if (series.length < 2) {
            // A trend needs two recorded days: the seed project is created today.
            for (const key of DELTAS) {
              j.expect(
                deltas[key] === undefined,
                `one recorded day has no ${key} delta, got ${String(deltas[key])}`
              );
            }
            j.expect(
              caveatsOf(day).some((c) =>
                /recorded day|no recorded|starts \d{4}-\d{2}-\d{2}/i.test(c)
              ),
              `day one says so in the caveats: ${JSON.stringify(caveatsOf(day))}`
            );
          } else {
            for (const key of DELTAS) {
              j.expect(
                deltas[key] === undefined || Number.isFinite(deltas[key]),
                `${key} is a number when present`
              );
            }
          }
          const wide = await brief(ctx, "trends", { periodDays: 30 });
          j.equal(wide.periodDays, 30, "a different period is honoured");
          // exec: trends are for the exec's follow-up reading; nothing to send.
          j.expect(
            arr(day.nextActions, "nextActions").length === 0,
            "trends recommend nothing to do"
          );
        }
      );
    } finally {
      await j.step(
        "teardown: the probe milestone, its issues and the sprint scope are removed",
        async () => {
          for (const fixture of fixtures.reverse()) await fixture.cleanup().catch(() => undefined);
        }
      );
    }
  },
});

/** The exec digest's insight of `type` about `ref`, once the fixture shows. */
async function pollDigest(
  ctx: SeedContext,
  projectId: string,
  type: string,
  ref: string
): Promise<Json> {
  return (await pollUntil(
    `exec digest raises ${type} about ${ref}`,
    async () =>
      insightAbout(
        await insightItems(ctx, projectId, { role: "exec", types: [type], limit: 50 }),
        type,
        ref
      ) ?? null,
    (found) => found !== null,
    { timeoutMs: 90_000, everyMs: 5_000 }
  )) as Json;
}
