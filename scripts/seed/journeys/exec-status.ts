import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { arr, isClosedStatus, num, rec, str } from "./read-helpers";

/**
 * Engineering manager reporting up: "is the status update I publish true, and
 * are the milestone percentages behind it right?"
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

    const lines: string[] = [];
    let anyOverdue = false;
    let anyAtRisk = false;
    await j.step("Decision: what progress to report - milestone % matches the issues", async () => {
      for (const ref of milestones) {
        const { data } = await ctx.client.call("manage_milestones", {
          action: "get_metrics",
          milestoneId: String(ref.number),
        });
        const m = rec(data, `metrics of ${ref.title}`);
        const { data: listed } = await ctx.client.call("manage_issues", {
          action: "list",
          milestone: String(ref.number),
          status: "all",
          limit: 100,
        });
        const issues = arr(listed, `issues of ${ref.title}`, "issues", "items");
        const closed = issues.filter((i) => isClosedStatus(i.status)).length;
        if (issues.length < 100) {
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

    const expectedStatus = (): "AT_RISK" | "ON_TRACK" =>
      anyOverdue || anyAtRisk ? "AT_RISK" : "ON_TRACK";
    let created: { id: string; status: string } | undefined;
    await j.step("Decision: what status to publish - the update states reality", async () => {
      const { data: rootIssue } = await ctx.client.call("manage_issues", {
        action: "get",
        issueId: String(chain[0]),
      });
      const rootOpen = !isClosedStatus(rec(rootIssue, "root blocker").status);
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
      const { data } = await ctx.client.call("manage_status_updates", {
        action: "create",
        projectId,
        status,
        body,
        ...(latestDue ? { targetDate: latestDue.slice(0, 10) } : {}),
      });
      const update = rec(data, "created status update");
      created = { id: str(update, "id", "status update"), status };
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
          () => ctx.client.call("manage_status_updates", { action: "list", projectId, first: 5 }),
          (r) => arr(r.data, "status updates", "statusUpdates").some((u) => u.id === id)
        );
        const updates = arr(listed.data, "status updates", "statusUpdates");
        j.equal(updates[0]?.id, id, "the update just published must be listed first");
        const { data } = await ctx.client.call("manage_status_updates", {
          action: "get",
          statusUpdateId: id,
        });
        const got = rec(data, "status update");
        j.equal(got.status, status, "status after read-back");
        for (const line of lines)
          j.expect(String(got.body).includes(line), `body lost the line "${line}"`);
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
