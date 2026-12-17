import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { isClosedStatus, num, str } from "./read-helpers";
import {
  act,
  arr,
  checkNextActions,
  dataOf,
  entity,
  insightAbout,
  insightItems,
  listPage,
  ownInsights,
  parseNextActions,
  rec,
  str as text,
} from "./support";

const SEVERITIES = ["critical", "high", "medium", "low"];

/**
 * Engineering manager reporting up: "is the status update I publish true, and
 * are the milestone percentages behind it right?" The executive reads what
 * needs a decision, not a dashboard.
 *
 * The seed holds two schedules that are already slipping (labels-milestones): a milestone three
 * days past due with open issues, and one due in five days whose open scope cannot finish at the
 * pace the board shows. Every decision below is judged against that known truth.
 */
export const journey = defineJourney({
  name: "exec-status",
  role: "em",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const overdue = need(ctx.shared, "slip.overdue");
    const tight = need(ctx.shared, "slip.tight");
    const milestones = [
      need(ctx.shared, "milestones.mvp"),
      need(ctx.shared, "milestones.ga"),
      overdue.milestone,
      tight.milestone,
    ];

    await j.step(
      "Decision: what needs an executive - only high and critical items, each with evidence and a call",
      async () => {
        const body = await entity(ctx, "insights", {
          action: "list",
          role: "exec",
          projectId,
          minSeverity: "high",
          limit: 50,
        });
        j.equal(body.role, "exec", "the digest is for the executive");
        const items = arr(body.items, "digest.items").map((i, n) => rec(i, `items[${n}]`));
        for (const insight of items) {
          const id = str(insight, "id", "insight");
          j.expect(
            insight.severity === "critical" || insight.severity === "high",
            `${id} is ${String(insight.severity)}: an executive digest with minSeverity high must hide the rest`
          );
          j.expect(SEVERITIES.includes(String(insight.severity)), `${id}: unknown severity`);
          j.expect(
            arr(insight.evidence, `${id}.evidence`).length >= 1,
            `${id}: no evidence behind the headline`
          );
          j.expect(arr(insight.next, `${id}.next`).length >= 1, `${id}: no call to act on it`);
        }
        const everything = await entity(ctx, "insights", {
          action: "list",
          role: "exec",
          projectId,
          limit: 50,
        });
        const total = arr(everything.items, "items").length;
        j.expect(
          items.length <= total,
          `a severity floor cannot add insights (${items.length} high+ against ${total} in all)`
        );
        j.equal(
          typeof rec(body.suppressed, "suppressed").count,
          "number",
          "what the floor hid is counted, never silent"
        );
        for (const insight of ownInsights(ctx, items).slice(0, 3)) {
          await checkNextActions(
            ctx,
            parseNextActions(insight.next, `next of ${String(insight.id)}`),
            `exec insight ${String(insight.id)}`
          );
        }
      }
    );

    await j.step(
      "Decision: which milestone needs the executive - the overdue one is raised with its slip, the executive can escalate it",
      async () => {
        const ref = String(overdue.milestone.number);
        const items = await pollUntil(
          "exec digest raises the overdue milestone",
          () => insightItems(ctx, projectId, { role: "exec", types: ["milestone_at_risk"] }),
          (found) => insightAbout(found, "milestone_at_risk", ref) !== undefined,
          { timeoutMs: 30_000 }
        );
        const hit = rec(insightAbout(items, "milestone_at_risk", ref), "overdue insight");
        j.expect(
          arr(hit.roles, "roles").includes("exec"),
          "an overdue milestone is addressed to the executive"
        );
        const slip = arr(hit.evidence, "evidence")
          .map((e) => rec(e, "evidence"))
          .find((e) => e.metric === "slip_days");
        j.expect(
          typeof slip?.value === "number" && slip.value >= 3,
          `the insight must carry the days overdue (>= 3), carries ${JSON.stringify(slip)}`
        );
        const first = parseNextActions(hit.next, "milestone_at_risk next")[0];
        j.equal(first?.tool, "manage_milestones", "the first call inspects the milestone");
        j.equal(first?.args.milestoneId, ref, "the first call names the overdue milestone");
      }
    );

    const lines: string[] = [];
    await j.step("Decision: what progress to report - milestone % matches the issues", async () => {
      for (const ref of milestones) {
        const m = await entity(ctx, "manage_milestones", {
          action: "get_metrics",
          milestoneId: String(ref.number),
        });
        const page = listPage(
          (
            await ctx.client.call("manage_issues", {
              action: "list",
              milestone: String(ref.number),
              status: "all",
              limit: 100,
            })
          ).data,
          `issues of ${ref.title}`
        );
        const issues = page.items;
        const closed = issues.filter((i) => isClosedStatus(i.status)).length;
        if (!page.hasMore) {
          j.equal(
            num(m, "totalIssues", ref.title),
            issues.length,
            `${ref.title}: totalIssues vs the issue list`
          );
          j.equal(
            num(m, "closedIssues", ref.title),
            closed,
            `${ref.title}: closedIssues vs the issue list`
          );
        }
        const total = num(m, "totalIssues", ref.title);
        const expected =
          total === 0 ? 0 : Math.round((num(m, "closedIssues", ref.title) / total) * 100);
        const pct = num(m, "completionPercentage", ref.title);
        j.expect(
          Math.abs(pct - expected) <= 1,
          `${ref.title}: completionPercentage ${pct} != expected ${expected}`
        );
        lines.push(`${ref.title}: ${pct}% (${num(m, "closedIssues", ref.title)}/${total} closed)`);

        // The fixtures' truth: the overdue milestone is overdue with all its work open; the tight
        // one is not overdue yet and has made the progress the seed gave it.
        if (ref.number === overdue.milestone.number) {
          j.equal(m.isOverdue, true, `${ref.title} is past due with open work: isOverdue`);
          j.equal(
            num(m, "openIssues", ref.title),
            overdue.issues.length,
            `${ref.title}: open issues`
          );
          j.expect(num(m, "daysOverdue", ref.title) >= 3, `${ref.title}: daysOverdue >= 3`);
        }
        if (ref.number === tight.milestone.number) {
          j.expect(m.isOverdue !== true, `${ref.title} is due in the future, not overdue`);
          j.equal(num(m, "openIssues", ref.title), tight.open.length, `${ref.title}: open issues`);
          j.equal(
            num(m, "closedIssues", ref.title),
            tight.closed.length,
            `${ref.title}: closed issues`
          );
        }
      }
    });

    await j.step(
      "Decision: will the schedules hold - the overdue and the tight milestone are both off track, the tight one with a finish beyond its date",
      async () => {
        const brief = await pollUntil(
          "milestone_health sees the tight milestone's throughput",
          () => entity(ctx, "analytics", { action: "milestone_health", projectId }),
          (b) =>
            arr(b.milestones, "milestones").some((m) => {
              const health = rec(m, "health");
              return (
                rec(health.milestone, "milestone").number === tight.milestone.number &&
                health.throughputPerDay !== undefined
              );
            }),
          { timeoutMs: 45_000 }
        );
        const health = new Map(
          arr(brief.milestones, "milestones").map((m) => {
            const h = rec(m, "health");
            return [rec(h.milestone, "milestone").number, h] as const;
          })
        );
        const late = rec(health.get(overdue.milestone.number), "overdue milestone health");
        j.equal(late.verdict, "off_track", "a milestone past due with open issues is off_track");
        j.expect(
          typeof late.daysOverdue === "number" && late.daysOverdue >= 3,
          "the brief says how many days overdue"
        );
        const squeezed = rec(health.get(tight.milestone.number), "tight milestone health");
        j.equal(
          squeezed.verdict,
          "off_track",
          `${tight.open.length} open at 1 closed per window cannot finish in five days`
        );
        j.expect(
          typeof squeezed.projectedFinish === "string" &&
            Date.parse(squeezed.projectedFinish) > Date.parse(tight.milestone.dueOn),
          `the projected finish ${String(squeezed.projectedFinish)} must lie beyond the due date ${tight.milestone.dueOn}`
        );
      }
    );

    await j.step(
      "Decision: can we ship the MVP - release readiness names what blocks it",
      async () => {
        const mvp = milestones[0];
        const brief = await entity(ctx, "analytics", {
          action: "release_readiness",
          projectId,
          milestone: mvp.number,
        });
        const readiness = rec(brief.readiness, "readiness");
        const blocking = arr(readiness.blocking, "readiness.blocking").map((b, i) =>
          rec(b, `blocking[${i}]`)
        );
        j.equal(
          readiness.ready,
          blocking.length === 0,
          "ready is true exactly when nothing blocks the release"
        );
        const metrics = await entity(ctx, "manage_milestones", {
          action: "get_metrics",
          milestoneId: String(mvp.number),
        });
        if (num(metrics, "openIssues", mvp.title) > 0) {
          j.equal(readiness.ready, false, `${mvp.title} still has open issues, so it is not ready`);
          j.expect(
            blocking.some((b) => b.kind === "open_issue"),
            "an unfinished milestone is blocked by its open issues"
          );
        }
        for (const blocker of blocking) {
          str(blocker, "ref", "blocker");
          str(blocker, "reason", `blocker ${String(blocker.ref)}`);
          j.expect(
            ["open_issue", "open_pr", "failing_ci", "unreviewed_pr", "missing_notes"].includes(
              String(blocker.kind)
            ),
            `unknown blocker kind ${String(blocker.kind)}`
          );
        }
        await checkNextActions(
          ctx,
          parseNextActions(brief.nextActions ?? [], "release_readiness nextActions"),
          "release_readiness"
        );
      }
    );

    // The status is the product's, not ours: ask for the draft, judge it against the fixtures,
    // then publish THAT draft.
    let published: { id: string; status: string; body: string } | undefined;
    await j.step(
      "Decision: what status to publish - the draft is not ON_TRACK with an overdue milestone, posts nothing, and its call is the one I send",
      async () => {
        const before = listPage(
          (await ctx.client.call("manage_status_updates", { action: "list", projectId, limit: 5 }))
            .data,
          "status updates before the draft"
        );
        const brief = await entity(ctx, "analytics", { action: "status_draft", projectId });
        const draft = rec(brief.draft, "draft");
        const suggested = str(draft, "suggestedStatus", "draft");
        j.expect(
          suggested !== "ON_TRACK",
          `"${overdue.milestone.title}" is overdue with open issues but the draft suggests ON_TRACK`
        );
        j.equal(
          suggested,
          "OFF_TRACK",
          "an overdue milestone is the worst verdict: the draft says OFF_TRACK"
        );
        j.expect(
          arr(draft.rationale, "draft.rationale").length >= 1,
          "the draft says why it suggests that status"
        );
        // The contract drops `draft.body` and `components`: the body to post rides in the create
        // call and each judged component is one `<subject>: <verdict> — <why>` rationale line.
        const actions = parseNextActions(brief.nextActions, "status_draft nextActions");
        const post = actions[0];
        j.expect(post !== undefined, "the draft offers no call to post it");
        if (!post) return;
        const draftBody = str(post.args, "body", "status_draft create call");
        j.expect(/risk/i.test(draftBody), "an off-track draft names its risks");
        const rationale = arr(draft.rationale, "draft.rationale").map(String);
        const judged = rationale.find((line) =>
          line.startsWith(`milestone ${overdue.milestone.title}: `)
        );
        // The draft lists at most five judged components, worst first, and ends "…and N more." when
        // it cut some off: behind five other off-track components the overdue milestone has no line
        // of its own. Its verdict is then read from milestone_health, which is not capped.
        if (judged === undefined && rationale.some((line) => /^…and \d+ more\.$/.test(line))) {
          const health = await entity(ctx, "analytics", {
            action: "milestone_health",
            projectId,
            milestone: overdue.milestone.number,
          });
          const own = arr(health.milestones, "milestones")
            .map((m) => rec(m, "health"))
            .find((h) => rec(h.milestone, "milestone").number === overdue.milestone.number);
          j.equal(
            own?.verdict,
            "off_track",
            `the draft's rationale is capped (${JSON.stringify(rationale)}); milestone_health must judge the overdue milestone off_track`
          );
        } else {
          j.expect(
            judged !== undefined,
            `the status rests on the overdue milestone, rationale: ${JSON.stringify(rationale)}`
          );
          j.expect(
            judged?.startsWith(`milestone ${overdue.milestone.title}: off_track`) === true,
            `the overdue milestone is judged off_track, got ${JSON.stringify(judged)}`
          );
        }

        // A draft is a preview: reading it posted nothing.
        const after = listPage(
          (await ctx.client.call("manage_status_updates", { action: "list", projectId, limit: 5 }))
            .data,
          "status updates after the draft"
        );
        j.equal(
          after.items[0]?.id,
          before.items[0]?.id,
          "reading a draft must not post a status update"
        );

        // nextActions[0] is the call that posts it: run it as an agent would.
        j.equal(post.tool, "manage_status_updates", "the first recommendation posts the draft");
        j.equal(post.args.action, "create", "the first recommendation is a create");
        j.equal(post.effect, "write", "posting is a write");
        j.equal(post.args.status, suggested, "the call carries the drafted status");
        await checkNextActions(ctx, [post], "status_draft", { execute: false });
        const posted = dataOf(await act(ctx, post.tool, post.args), "posted draft");
        const postedId = text(posted.id, "posted status update id");
        // GitHub offers no delete mutation for status updates: record it without cleanup.
        ctx.manifest.record({ domain: "journeys", kind: "status-update", id: postedId });
        j.equal(posted.status, suggested, "the posted update carries the drafted status");
        published = { id: postedId, status: suggested, body: draftBody };
        await checkNextActions(ctx, actions.slice(1), "rest of status_draft nextActions");
      }
    );

    await j.step(
      "Decision: can stakeholders read it back - newest first, same status and body",
      async () => {
        j.expect(published !== undefined, "no status update was published");
        if (!published) return;
        const { id, status, body } = published;
        const listed = await pollUntil(
          "status update visible in list",
          async () =>
            listPage(
              (
                await ctx.client.call("manage_status_updates", {
                  action: "list",
                  projectId,
                  limit: 5,
                  view: "detail",
                })
              ).data,
              "status updates"
            ),
          (page) => page.items.some((u) => u.id === id)
        );
        j.equal(listed.items[0]?.id, id, "the update just published must be listed first");
        const got = dataOf(
          await act(ctx, "manage_status_updates", { action: "get", statusUpdateId: id }),
          "status update"
        );
        j.equal(got.status, status, "status after read-back");
        j.equal(got.body, body, "the published body is the drafted body");
        const unknown = await ctx.client.invoke("manage_status_updates", {
          action: "get",
          statusUpdateId: "PVTSU_does_not_exist",
        });
        j.expect(unknown.isError, "an unknown status update id is an error, not an empty success");
      }
    );

    await j.step(
      "Decision: is the report honest - the published update is never ON_TRACK and the board lists the overdue milestone it rests on",
      async () => {
        j.expect(published !== undefined, "no status update was published");
        if (!published) return;
        j.expect(
          published.status !== "ON_TRACK",
          "an overdue milestone exists but the published update says ON_TRACK"
        );
        const summary = await entity(ctx, "analytics", { action: "project_summary", projectId });
        if (summary.truncated !== true) {
          const flagged = arr(summary.overdueMilestones, "overdueMilestones").map(
            (m) => rec(m, "milestone").title
          );
          j.expect(
            flagged.includes(overdue.milestone.title),
            `project_summary must list the overdue milestone, lists [${flagged.join(", ")}]`
          );
        }
      }
    );
  },
});
