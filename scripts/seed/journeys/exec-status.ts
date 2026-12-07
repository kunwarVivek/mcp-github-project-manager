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
  listPage,
  parseNextActions,
  rec,
  str as text,
} from "./support";

const SEVERITIES = ["critical", "high", "medium", "low"];

/**
 * Engineering manager reporting up: "is the status update I publish true, and
 * are the milestone percentages behind it right?" The executive reads what
 * needs a decision, not a dashboard.
 */
export const journey = defineJourney({
  name: "exec-status",
  role: "em",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const milestones = [need(ctx.shared, "milestones.mvp"), need(ctx.shared, "milestones.ga")];
    const chain = need(ctx.shared, "work.blockedChain");
    const now = Date.now();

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
        for (const insight of items.slice(0, 3)) {
          await checkNextActions(
            ctx,
            parseNextActions(insight.next, `next of ${String(insight.id)}`),
            `exec insight ${String(insight.id)}`
          );
        }
      }
    );

    const lines: string[] = [];
    let anyOverdue = false;
    let anyAtRisk = false;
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
        const pastDue = now > new Date(ref.dueOn).getTime() && num(m, "openIssues", ref.title) > 0;
        if (pastDue || m.isOverdue === true) anyOverdue = true;
        if (m.isAtRisk === true) anyAtRisk = true;
      }
    });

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

    const expectedStatus = (): "AT_RISK" | "ON_TRACK" =>
      anyOverdue || anyAtRisk ? "AT_RISK" : "ON_TRACK";
    let created: { id: string; status: string } | undefined;
    await j.step("Decision: what status to publish - the update states reality", async () => {
      const rootIssue = await entity(ctx, "manage_issues", {
        action: "get",
        issueId: String(chain[0]),
      });
      const rootOpen = !isClosedStatus(rootIssue.status);
      const status = rootOpen && chain.length > 1 ? "AT_RISK" : expectedStatus();
      const latestDue = milestones
        .map((m) => m.dueOn)
        .sort()
        .at(-1);
      const body = [
        `Seed status ${ctx.runId}`,
        ...lines,
        rootOpen
          ? `Blocked: #${chain[0]} holds up ${chain.length - 1} downstream issue(s).`
          : "No blockers.",
      ].join("\n");
      const update = dataOf(
        await act(ctx, "manage_status_updates", {
          action: "create",
          projectId,
          status,
          body,
          ...(latestDue ? { targetDate: latestDue.slice(0, 10) } : {}),
        }),
        "created status update"
      );
      created = { id: text(update.id, "status update id"), status };
      j.equal(update.status, status, "created status update status");
      j.expect(String(update.body).includes(ctx.runId), "created body lost the run id");
      // GitHub offers no delete mutation for status updates: record it without cleanup.
      ctx.manifest.record({ domain: "journeys", kind: "status-update", id: created.id });
    });

    await j.step(
      "Decision: can stakeholders read it back - newest first, same content",
      async () => {
        j.expect(created !== undefined, "no status update was created");
        if (!created) return;
        const { id, status } = created;
        const listed = await pollUntil(
          "status update visible in list",
          async () =>
            listPage(
              (
                await ctx.client.call("manage_status_updates", {
                  action: "list",
                  projectId,
                  limit: 5,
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
        for (const line of lines)
          j.expect(String(got.body).includes(line), `body lost the line "${line}"`);
        const unknown = await ctx.client.invoke("manage_status_updates", {
          action: "get",
          statusUpdateId: "PVTSU_does_not_exist",
        });
        j.expect(unknown.isError, "an unknown status update id is an error, not an empty success");
      }
    );

    await j.step(
      "Decision: save me the writing - the draft is honest, posts nothing, and its call posts it",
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
          ["ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE", "INACTIVE"].includes(suggested),
          `unknown suggested status ${suggested}`
        );
        j.expect(
          arr(draft.rationale, "draft.rationale").length >= 1,
          "the draft says why it suggests that status"
        );
        if (anyOverdue) {
          j.expect(
            suggested !== "ON_TRACK",
            "an overdue milestone exists but the draft suggests ON_TRACK"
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
        const actions = parseNextActions(brief.nextActions, "status_draft nextActions");
        const post = actions[0];
        j.expect(post !== undefined, "the draft offers no call to post it");
        if (!post) return;
        j.equal(post.tool, "manage_status_updates", "the first recommendation posts the draft");
        j.equal(post.args.action, "create", "the first recommendation is a create");
        j.equal(post.effect, "write", "posting is a write");
        // The body travels once, inside the create call.
        const draftBody = str(post.args, "body", "status_draft create call");
        await checkNextActions(ctx, [post], "status_draft", { execute: false });
        const posted = dataOf(await act(ctx, post.tool, post.args), "posted draft");
        const postedId = text(posted.id, "posted status update id");
        ctx.manifest.record({ domain: "journeys", kind: "status-update", id: postedId });
        const visible = await pollUntil(
          "posted draft visible in list",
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
          (page) => page.items.some((u) => u.id === postedId)
        );
        const mine = visible.items.find((u) => u.id === postedId);
        j.equal(
          rec(mine, "posted update").status,
          suggested,
          "the posted update carries the drafted status"
        );
        j.equal(
          rec(mine, "posted update").body,
          draftBody,
          "the posted update carries the drafted body"
        );
        await checkNextActions(ctx, actions.slice(1), "rest of status_draft nextActions");
      }
    );

    await j.step(
      "Decision: is the report honest - never ON_TRACK with an overdue milestone",
      async () => {
        j.expect(created !== undefined, "no status update was created");
        if (!created) return;
        if (anyOverdue)
          j.expect(
            created.status !== "ON_TRACK",
            "an overdue milestone exists but the update says ON_TRACK"
          );
      }
    );
  },
});
