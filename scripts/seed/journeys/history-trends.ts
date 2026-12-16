import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, sleep } from "../runtime/util";
import { act, arr, entity, int, rec } from "./support";
import {
  addIssuesToProject,
  createJourneyProject,
  fixtureIssue,
  startWorker,
  stopWorkers,
  type Worker,
} from "./support-resilience";

const JOURNEY = "history-trends";
const OPEN_ITEMS = 3;

/**
 * Role: exec reading how the project moves over time. The daily digest is recorded on the registry
 * branch by a server watching the project (`PROJECT_ID`, `HISTORY_DIGEST_INTERVAL_MS`), and the
 * `trends` brief of ANY server reads it back. The seed project is brand new, so it is day one:
 * the brief must say so honestly (no comparison yet, no fabricated delta) instead of drawing a trend
 * from one point, and a project nobody ever recorded must say there is no history.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 100,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const issueNumbers: number[] = [];
    const workers: Worker[] = [];
    const today = new Date().toISOString().slice(0, 10);

    const trends = (projectId: string) =>
      entity(ctx, "analytics", { action: "trends", projectId, periodDays: 7 });
    const seriesOf = (brief: Record<string, unknown>) =>
      arr(brief.series, "series").map((p) => rec(p, "series point"));

    try {
      const fx = await j.step(
        "setup: a watched project (3 open items, 1 closed) and a second project nobody records",
        async () => {
          const watched = await createJourneyProject(ctx, JOURNEY, "History watched");
          const unwatched = await createJourneyProject(ctx, JOURNEY, "History unwatched");
          const issues = [];
          for (let i = 1; i <= OPEN_ITEMS + 1; i++) {
            issues.push(await fixtureIssue(ctx, JOURNEY, `item-${i}`, `History item ${i}`));
          }
          issueNumbers.push(...issues.map((i) => i.number));
          await addIssuesToProject(ctx, JOURNEY, watched, issues);
          const [done] = issues;
          if (!done) throw new Error("no fixture issue");
          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(done.number),
            status: "closed",
          });
          return { watched, unwatched };
        },
        { critical: true }
      );
      if (!fx) return;
      const { watched, unwatched } = fx;

      await j.step(
        "before any digest exists the brief says there is no history (no invented series, no delta) and names what is missing",
        async () => {
          const brief = await trends(unwatched);
          j.equal(seriesOf(brief).length, 0, "no recorded day, no points");
          j.equal(rec(brief.deltas, "deltas"), {}, "no delta without history");
          j.expect(
            arr(brief.caveats, "caveats").some((c) =>
              /no recorded day|no .*history|no trend/i.test(String(c))
            ),
            `the caveats must say no history is recorded: ${JSON.stringify(brief.caveats)}`
          );
        }
      );

      await j.step(
        "a server watching the project records today's digest; the brief of a DIFFERENT process reads it: today, the real open and closed counts",
        async () => {
          const watcher = await startWorker(ctx, {
            PROJECT_ID: watched,
            HISTORY_DIGEST_INTERVAL_MS: "5000",
            INSIGHT_PUSH_INTERVAL_MS: "0",
          });
          workers.push(watcher);
          const brief = await pollUntil(
            "today's digest is on the registry branch",
            () => trends(watched),
            (b) => seriesOf(b).length > 0,
            { timeoutMs: 90_000, everyMs: 5_000 }
          );
          const series = seriesOf(brief);
          j.equal(series.length, 1, "one line per day");
          const point = series[0];
          j.equal(point?.day, today, "the digest is today's");
          j.equal(
            point?.open,
            OPEN_ITEMS,
            `the digest counts the ${OPEN_ITEMS} open items of the board`
          );
          j.expect(
            int(point?.closed, "closed") >= 1,
            `the digest counts the closed item, counts ${String(point?.closed)}`
          );
        }
      );

      await j.step(
        "day one is reported honestly: the brief says a trend needs at least 2 recorded days and carries no open-items delta",
        async () => {
          const brief = await trends(watched);
          j.expect(
            arr(brief.caveats, "caveats").some((c) =>
              /at least 2 recorded days|needs at least 2/i.test(String(c))
            ),
            `day one must carry the "needs 2 days" caveat: ${JSON.stringify(brief.caveats)}`
          );
          j.expect(
            rec(brief.deltas, "deltas").open === undefined,
            `no open delta may be invented from one point: ${JSON.stringify(brief.deltas)}`
          );
        }
      );

      await j.step(
        "the day is recorded once: more ticks add no second line, and the history outlives the process that wrote it",
        async () => {
          await sleep(12_000);
          j.equal(seriesOf(await trends(watched)).length, 1, "still one line for today");
          await workers[0]?.client.kill();
          const after = seriesOf(await trends(watched));
          j.equal(after.length, 1, "the digest is read from GitHub, not from the dead process");
          j.equal(after[0]?.open, OPEN_ITEMS, "with the same counts");
        }
      );
    } finally {
      await stopWorkers(workers);
      for (const n of issueNumbers) {
        await ctx.client
          .invoke("manage_issues", { action: "update", issueId: String(n), status: "closed" })
          .catch(() => undefined);
      }
    }
  },
});
