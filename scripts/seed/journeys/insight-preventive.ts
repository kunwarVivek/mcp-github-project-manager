import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { gh, githubToken, openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { PREVENTIVE_STALE_LIMIT_MINUTES } from "../runtime/policy";
import { pollUntil, sleep, stepKey, tagged } from "../runtime/util";
import {
  act,
  agentRecord,
  arr,
  boardStatusIs,
  checkNextActions,
  dataOf,
  ensureLabel,
  guardTeamPolicy,
  handOverForReview,
  insightAbout,
  insightCovering,
  insightItems,
  int,
  listAll,
  type NextAction,
  parseNextActions,
  rec,
  registerAgent,
  send,
  setPolicy,
  str,
  teardown,
} from "./support";
import {
  addIssuesToProject,
  anyRoleCanCall,
  beat,
  createJourneyProject,
  fixtureIssue,
  poolCheckout,
} from "./support-resilience";

const JOURNEY = "insight-preventive";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/**
 * Engineers count as stale after this many minutes. Silence is reported in whole minutes and
 * `agent_stale_soon` needs 70% of the limit, so with 2.8 the warning window is silence in [120 s, 168 s).
 */
const LIMIT_MINUTES = PREVENTIVE_STALE_LIMIT_MINUTES;
const SOON_FROM_MS = 125_000;
const STALE_AFTER_MS = 172_000;

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** What one preventive insight must look like. */
interface Row {
  type: string;
  where: string;
  subjectKind: string;
  subjectRef: string;
  /** Roles that must each see it. */
  roles: string[];
  /** Evidence: a number at least `atLeast`, or at least its own threshold. */
  evidence: Array<{ metric: string; atLeast: number } | { metric: string; atThreshold: true }>;
  /** It names a breach in the future: the warning comes before the slip. */
  forecast: boolean;
  /** It asks the reader to decide (question, options with consequences, decide-by, owner). */
  decision: boolean;
  /** The lead call goes to this tool and action. */
  lead: { tool: string; action: string };
  /** Refs it must name among its related subjects. */
  related?: string[];
}

/**
 * Role: PM / EM / exec being warned BEFORE the slip (invariant 4: preventive, not a re-listing of
 * events). Every fixture is in a state where the damage is still avoidable:
 *
 *  - release_unlikely  a milestone due in 4 days: forecast slips AND a blocked chain holds its scope (decision)
 *  - scope_creep       a running sprint that grew since it started (decision)
 *  - single_point_of_failure  one holder carries most of a milestone's open work
 *  - backlog_*         unprioritized / unestimated / orphaned backlog (grouped; stale is held back while young)
 *  - review_sla_forecast  a review at 20 h of a 24 h SLA, then review_queue_aging once it is past it
 *  - agent_stale_soon + claim_at_risk  a claim holder at 70-100% of its stale limit, then agent_stale
 *
 * Each carries a forecast or decision where it should, is addressed to the roles it is for, and its
 * lead call is one a reader of that role can send from its own toolbox.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "em",
  // Lowers the team's stale limit while it runs.
  serial: true,
  needsDomains: ["preflight", "labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 500,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    // Milestones are repo-wide: left open, this one would be the nearest-due release every later
    // journey judges.
    let milestoneNumber: number | undefined;
    const labelStale = `journey:${JOURNEY}-stale-${ctx.runId}`;
    const labelReview = `journey:${JOURNEY}-review-${ctx.runId}`;

    // The guard comes first: every change of the stale limit below is recorded in the manifest
    // before it is sent and put back in the end (or by cleanup after a kill).
    const guard = await j.step(
      "setup: the team policy in force, guarded",
      () => guardTeamPolicy(ctx, JOURNEY),
      { critical: true }
    );
    if (!guard) return;

    try {
      const fx = await j.step(
        "setup: a project of its own with a milestone due in 4 days (5 open, 1 closed, 2 blocked, 4 assigned to one login), a running sprint that grew, a plain backlog, one claim holder and one submitted review",
        async () => {
          await ensureLabel(
            ctx,
            labelStale,
            `Seed journey ${JOURNEY} stale holder, run ${ctx.runId}`
          );
          await ensureLabel(ctx, labelReview, `Seed journey ${JOURNEY} review, run ${ctx.runId}`);
          const projectId = await createJourneyProject(ctx, JOURNEY, "Preventive insight fixtures");
          const login = str(
            rec(await gh(await githubToken(), "GET", "/user"), "authenticated user").login,
            "token login"
          );

          const dueOn = new Date(Date.now() + 4 * DAY_MS).toISOString();
          const milestone = dataOf(
            await act(ctx, "manage_milestones", {
              action: "create",
              title: tagged(ctx, "Preventive release (due in 4 days)"),
              description: `Seed ${ctx.runId}: far more open scope than the team closes`,
              dueDate: dueOn,
              idempotencyKey: stepKey(ctx, `${JOURNEY}-milestone`),
            }),
            "manage_milestones/create"
          );
          const msNumber = int(milestone.number, "milestone number");
          milestoneNumber = msNumber;
          const msNode = str(milestone.id, "milestone node id");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "milestone",
            id: String(msNumber),
            number: msNumber,
            nodeId: msNode,
            cleanup: {
              tool: "manage_milestones",
              args: { action: "delete", milestoneId: String(msNumber) },
            },
          });

          const mk = async (
            step: string,
            title: string,
            labels: string[] = [],
            extra: Json = {}
          ) => {
            const issue = await fixtureIssue(ctx, JOURNEY, step, title, labels, extra);
            issueNumbers.push(issue.number);
            return issue;
          };
          // Milestone: one closed (the only throughput), five open; A1 blocks A2 and A3; A1-A4 are one login's.
          const done = await mk("m-done", "Release item done", [], { milestoneId: msNode });
          const open = [];
          for (let i = 1; i <= 5; i++) {
            open.push(
              await mk(`m-open-${i}`, `Release item ${i}`, [], {
                milestoneId: msNode,
                ...(i <= 4 ? { assignees: [login] } : {}),
              })
            );
          }
          // Sprint scope: four items, all created after the sprint started.
          const sprintItems = [];
          for (let i = 1; i <= 4; i++) sprintItems.push(await mk(`s-${i}`, `Sprint item ${i}`));
          // Plain backlog: no milestone, sprint, priority or estimate.
          const backlog = [];
          for (let i = 1; i <= 5; i++) backlog.push(await mk(`b-${i}`, `Backlog item ${i}`));
          const stale = await mk("stale-holder", "Stale-soon task: refund digest", [labelStale]);
          const review = await mk("review", "Review-SLA task: refund notice", [labelReview]);

          const everything = [done, ...open, ...sprintItems, ...backlog, stale, review];
          const itemIds = await addIssuesToProject(ctx, JOURNEY, projectId, everything);
          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(done.number),
            status: "closed",
          });
          const [a1, a2, a3] = open;
          if (!a1 || !a2 || !a3) throw new Error("milestone fixtures missing");
          for (const blocked of [a2, a3]) {
            await act(ctx, "manage_issues", {
              action: "add_blocker",
              issueId: String(blocked.number),
              blockingIssueId: String(a1.number),
            });
          }

          const sprint = dataOf(
            await act(ctx, "manage_sprints", {
              action: "create",
              projectId,
              title: tagged(ctx, "Preventive Sprint (grew after start)"),
              description: `Seed ${ctx.runId}: started yesterday, all of its scope was added since`,
              startDate: isoDay(-1),
              endDate: isoDay(6),
              idempotencyKey: stepKey(ctx, `${JOURNEY}-sprint`),
            }),
            "manage_sprints/create"
          );
          const sprintId = str(sprint.id, "sprint id");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "sprint",
            id: sprintId,
            cleanup: {
              tool: "manage_sprints",
              args: { action: "delete", projectId, sprintId, confirm: true },
            },
          });
          await act(ctx, "manage_sprints", {
            action: "add_issues",
            projectId,
            sprintId,
            issueIds: sprintItems.map((i) => String(i.number)),
          });

          const holder = await registerAgent(ctx, JOURNEY, "holder", "engineer");
          const author = await registerAgent(ctx, JOURNEY, "author", "engineer");
          const reviewer = await registerAgent(ctx, JOURNEY, "reviewer", "reviewer");
          agentIds.push(holder.agentId, author.agentId, reviewer.agentId);
          const heldClaim = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, labelStale, holder.agentId)),
            "holder checkout"
          );
          j.equal(heldClaim.issueNumber, stale.number, "the holder claims the stale-soon task");
          held.push({ agentId: holder.agentId, taskId: String(stale.number) });

          const authored = dataOf(
            await act(ctx, "agent_work", poolCheckout(projectId, labelReview, author.agentId)),
            "author checkout"
          );
          j.equal(authored.issueNumber, review.number, "the author claims the review task");
          held.push({ agentId: author.agentId, taskId: String(review.number) });
          const pr = await openPullRequest(ctx, JOURNEY, review.number, "review");
          await handOverForReview(ctx, author, review.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
          });
          await boardStatusIs(ctx, projectId, review, "review");

          return {
            projectId,
            msNumber,
            dueOn,
            sprintId,
            login,
            holder,
            author,
            review,
            stale,
            itemIds,
            a1,
          };
        },
        { critical: true }
      );
      if (!fx) return;
      const { projectId } = fx;

      const read = (role: string, types: string[], agentId?: string) =>
        insightItems(ctx, projectId, { role, types, ...(agentId ? { agentId } : {}) });

      /** Checks one preventive insight against its row; returns it. */
      const judge = async (row: Row, first = row.roles[0] as string): Promise<Json> => {
        const items = await pollUntil(
          `${row.type} raised for ${first} (${row.where})`,
          () => read(first, [row.type]),
          (found) => insightAbout(found, row.type, row.subjectRef) !== undefined,
          { timeoutMs: 60_000, everyMs: 4_000 }
        );
        const hit = rec(insightAbout(items, row.type, row.subjectRef), `${row.type} insight`);
        j.equal(rec(hit.subject, "subject").kind, row.subjectKind, `${row.type}: subject kind`);
        const roles = arr(hit.roles, "roles");
        for (const role of row.roles) {
          j.expect(
            roles.includes(role),
            `${row.type} must be addressed to ${role}, addressed to ${JSON.stringify(roles)}`
          );
          const seen = role === first ? items : await read(role, [row.type]);
          j.expect(
            insightAbout(seen, row.type, row.subjectRef) !== undefined,
            `${row.type} about ${row.subjectRef} is missing from the ${role} digest`
          );
        }
        const evidence = arr(hit.evidence, "evidence").map((e) => rec(e, "evidence"));
        for (const rule of row.evidence) {
          const found = evidence.find((e) => e.metric === rule.metric);
          j.expect(
            found !== undefined && typeof found.value === "number",
            `${row.type}: no numeric ${rule.metric} evidence, has ${JSON.stringify(evidence)}`
          );
          if (!found || typeof found.value !== "number") continue;
          if ("atThreshold" in rule) {
            j.expect(
              typeof found.threshold === "number" && found.value >= found.threshold,
              `${row.type}: ${rule.metric} ${found.value} is below its threshold ${JSON.stringify(found.threshold)}`
            );
          } else {
            j.expect(
              found.value >= rule.atLeast,
              `${row.type}: ${rule.metric} is ${found.value}, expected at least ${rule.atLeast}`
            );
          }
        }
        if (row.forecast) {
          const forecast = rec(hit.forecast, `${row.type} forecast`);
          j.expect(
            typeof forecast.breachAt === "string" && Date.parse(forecast.breachAt) > Date.now(),
            `${row.type}: it must warn about a breach still ahead, forecast ${JSON.stringify(forecast)}`
          );
        }
        if (row.decision) {
          const decision = rec(hit.decision, `${row.type} decision`);
          j.expect(
            typeof decision.question === "string" && decision.question.length > 0,
            `${row.type}: the decision needs a question`
          );
          const options = arr(decision.options, "decision.options").map((o) => rec(o, "option"));
          j.expect(options.length >= 2, `${row.type}: a decision offers at least two options`);
          for (const option of options) {
            j.expect(
              typeof option.label === "string" && typeof option.consequence === "string",
              `${row.type}: every option names its consequence: ${JSON.stringify(option)}`
            );
          }
          j.expect(
            typeof decision.decideBy === "string" && Date.parse(decision.decideBy) > Date.now(),
            `${row.type}: decide-by must still be ahead: ${JSON.stringify(decision.decideBy)}`
          );
          j.expect(
            typeof rec(decision.owner, "decision.owner").role === "string",
            `${row.type}: the decision has an owner role`
          );
        }
        if (row.related) {
          const related = arr(hit.relatedSubjects, "relatedSubjects").map((s) => rec(s, "s").ref);
          for (const ref of row.related) {
            j.expect(
              related.includes(ref),
              `${row.type} must name ${ref} among its related subjects, names ${JSON.stringify(related)}`
            );
          }
        }
        const next: NextAction[] = parseNextActions(hit.next, `${row.type} next`);
        const lead = next[0];
        j.expect(lead !== undefined, `${row.type}: no next call`);
        if (lead) {
          j.equal(lead.tool, row.lead.tool, `${row.type}: tool of the lead call`);
          j.equal(lead.args.action, row.lead.action, `${row.type}: action of the lead call`);
          j.expect(
            anyRoleCanCall(arr(hit.roles, "roles").map(String), lead),
            `${row.type}: the lead call ${lead.tool} is outside the toolbox of every role it is addressed to`
          );
        }
        await checkNextActions(ctx, next, `${row.type} next`, { execute: false });
        return hit;
      };

      // ---- manager-facing warnings ------------------------------------------------------------
      await j.step(
        "release_unlikely: a milestone due in 4 days is warned about with its decision (cut scope, move the date, add capacity) while the date is still ahead",
        async () => {
          await judge({
            type: "release_unlikely",
            where: "milestone due in 4 days, 5 open of 6, 2 blocked by one root",
            subjectKind: "milestone",
            subjectRef: String(fx.msNumber),
            roles: ["exec", "pm"],
            evidence: [
              { metric: "slip_days", atLeast: 0 },
              { metric: "blocked_open_items", atThreshold: true },
            ],
            forecast: true,
            decision: true,
            lead: { tool: "analytics", action: "release_readiness" },
            related: [`#${fx.a1.number}`],
          });
        }
      );

      await j.step(
        "scope_creep: a running sprint that grew after it started is warned about with its decision (cut, extend or absorb)",
        async () => {
          await judge({
            type: "scope_creep",
            where: "sprint started yesterday; all 4 items were added after",
            subjectKind: "sprint",
            subjectRef: fx.sprintId,
            roles: ["pm", "exec"],
            evidence: [
              { metric: "added_share", atThreshold: true },
              { metric: "added_since_start", atLeast: 3 },
            ],
            forecast: true,
            decision: true,
            lead: { tool: "analytics", action: "sprint_burndown" },
          });
        }
      );

      await j.step(
        "single_point_of_failure: one login holds 4 of the milestone's 5 open items; the warning goes to EM and PM",
        async () => {
          await judge({
            type: "single_point_of_failure",
            where: `${fx.login} holds A1-A4 of the milestone`,
            subjectKind: "milestone",
            subjectRef: String(fx.msNumber),
            roles: ["em", "pm"],
            evidence: [{ metric: "holder_share", atThreshold: true }],
            forecast: false,
            decision: false,
            lead: { tool: "manage_milestones", action: "get_metrics" },
          });
        }
      );

      for (const [type, metric, lead] of [
        [
          "backlog_unprioritized",
          "unprioritized_items",
          { tool: "manage_project", action: "list_fields" },
        ],
        [
          "backlog_unestimated",
          "unestimated_items",
          { tool: "manage_project", action: "list_fields" },
        ],
        ["backlog_orphaned", "orphaned_items", { tool: "manage_issues", action: "list" }],
      ] as const) {
        await j.step(
          `${type}: five or more backlog items without that attribute are raised once, as a count with examples, for the PM`,
          async () => {
            await judge({
              type,
              where: "five plain backlog items on the board",
              subjectKind: "project",
              subjectRef: projectId,
              roles: ["pm"],
              evidence: [{ metric, atThreshold: true }],
              forecast: false,
              decision: false,
              lead,
            });
          }
        );
      }

      await j.step(
        "backlog_stale is held back: nothing on a board created minutes ago is untouched for 30 days",
        async () => {
          const items = await read("pm", ["backlog_stale"]);
          j.expect(
            insightAbout(items, "backlog_stale", projectId) === undefined,
            "backlog_stale must not be raised for fresh items"
          );
        }
      );

      // ---- review SLA: forecast, then the reactive twin ------------------------------------
      const claimedAtField = await j.step(
        "review SLA: find the board field the wait is measured from",
        async () => {
          const { items } = await listAll(ctx, "manage_project", {
            action: "list_fields",
            projectId,
            view: "detail",
          });
          const field = items.find((f) => f.name === "agent_claimed_at");
          j.expect(field, "the project has no agent_claimed_at field");
          return str(rec(field, "field").id, "field id");
        }
      );
      j.expect(claimedAtField, "the review wait field was not found");
      if (!claimedAtField) return;
      const waitedHours = async (hours: number) => {
        await act(ctx, "manage_project", {
          action: "set_field_value",
          projectId,
          itemId: fx.itemIds.get(fx.review.number),
          fieldId: claimedAtField,
          value: new Date(Date.now() - hours * HOUR_MS).toISOString(),
        });
      };
      const reviewRow = (type: string): Row => ({
        type,
        where: `#${fx.review.number} submitted for review`,
        subjectKind: "project",
        subjectRef: projectId,
        roles: ["reviewer", "em", "orchestrator"],
        evidence: [],
        forecast: type === "review_sla_forecast",
        decision: false,
        lead: { tool: "agent_work", action: "checkout_task" },
        related: [`#${fx.review.number}`],
      });

      await j.step(
        "review_sla_forecast: a review that has waited 20 h of a 24 h SLA is warned about with its breach time; review_queue_aging (the reactive twin) is not raised yet",
        async () => {
          await waitedHours(20);
          const hit = await judge(reviewRow("review_sla_forecast"));
          const hours = arr(hit.evidence, "evidence")
            .map((e) => rec(e, "evidence"))
            .find((e) => e.metric === "hours_to_breach");
          j.expect(
            hours !== undefined &&
              typeof hours.value === "number" &&
              hours.value > 0 &&
              hours.value <= 6,
            `about 4 h are left before the SLA, evidence ${JSON.stringify(hours)}`
          );
          j.expect(
            !(await read("em", ["review_queue_aging"])).some(
              (i) => i.type === "review_queue_aging"
            ),
            "review_queue_aging must not fire before the SLA is missed"
          );
        }
      );

      await j.step(
        "once the SLA is missed the warning hands over: review_queue_aging is raised and review_sla_forecast is gone",
        async () => {
          await waitedHours(26);
          await pollUntil(
            "review_queue_aging raised",
            () => read("em", ["review_queue_aging", "review_sla_forecast"]),
            (items) =>
              items.some((i) => i.type === "review_queue_aging") &&
              !items.some((i) => i.type === "review_sla_forecast"),
            { timeoutMs: 60_000, everyMs: 4_000 }
          );
        }
      );

      // ---- agent about to go stale: the longest wait, so it goes last ------------------------
      let beatAt = 0;
      await j.step(
        "stale limit set to 2.8 minutes and the holder sends a heartbeat: it is live",
        async () => {
          await setPolicy(ctx, guard, { stale: { perRole: { engineer: LIMIT_MINUTES } } });
          await beat(ctx, fx.holder.agentId, String(fx.stale.number), 40);
          beatAt = Date.now();
          const items = await read("orchestrator", [
            "agent_stale",
            "agent_stale_soon",
            "claim_at_risk",
          ]);
          j.expect(
            insightCovering(items, "agent_stale", fx.holder.agentId) === undefined &&
              insightCovering(items, "agent_stale_soon", fx.holder.agentId) === undefined,
            "a holder that just beat is neither stale nor about to be"
          );
        }
      );

      await j.step(
        "agent_stale_soon and claim_at_risk fire while the claim can still be saved (about 2 minutes silent of 2.8): forecast ahead, worker told, and agent_stale is NOT raised yet",
        async () => {
          await sleep(Math.max(0, beatAt + SOON_FROM_MS - Date.now()));
          const types = ["agent_stale", "agent_stale_soon", "claim_at_risk"];
          const items = await pollUntil(
            "agent_stale_soon raised for the holder",
            () => read("orchestrator", types),
            (found) => insightCovering(found, "agent_stale_soon", fx.holder.agentId) !== undefined,
            { timeoutMs: Math.max(5_000, beatAt + 165_000 - Date.now()), everyMs: 4_000 }
          );
          j.expect(
            insightCovering(items, "agent_stale", fx.holder.agentId) === undefined,
            "agent_stale (the reactive twin) must not be raised while the holder is only close to its limit"
          );
          const soon = rec(insightCovering(items, "agent_stale_soon", fx.holder.agentId), "soon");
          j.equal(rec(soon.subject, "subject").ref, fx.holder.agentId, "the subject is the holder");
          const roles = arr(soon.roles, "roles");
          for (const role of ["worker", "em", "orchestrator"]) {
            j.expect(roles.includes(role), `agent_stale_soon must address ${role}`);
          }
          const forecast = rec(soon.forecast, "forecast");
          j.expect(
            typeof forecast.breachAt === "string" && Date.parse(forecast.breachAt) > Date.now(),
            `the stale time must still be ahead: ${JSON.stringify(forecast)}`
          );
          const evidence = arr(soon.evidence, "evidence").map((e) => rec(e, "e"));
          const silent = evidence.find((e) => e.metric === "silent_minutes");
          j.expect(
            silent !== undefined &&
              typeof silent.value === "number" &&
              typeof silent.threshold === "number" &&
              silent.value >= silent.threshold,
            `silence must be at or past the warning threshold: ${JSON.stringify(silent)}`
          );
          const next = parseNextActions(soon.next, "agent_stale_soon next");
          j.equal(next[0]?.tool, "agent_work", "the lead call is the worker's own");
          j.equal(next[0]?.args.action, "get_my_state", "the holder is told to check its state");
          j.equal(next[0]?.args.agentId, fx.holder.agentId, "for that agent");
          await checkNextActions(ctx, next, "agent_stale_soon next", { execute: false });
          // The worker sees it in its own digest.
          const own = await read("worker", ["agent_stale_soon"], fx.holder.agentId);
          j.expect(
            insightCovering(own, "agent_stale_soon", fx.holder.agentId) !== undefined,
            "the worker's own digest carries the warning"
          );

          const risk = rec(
            insightAbout(items, "claim_at_risk", `#${fx.stale.number}`),
            "claim_at_risk"
          );
          const riskRoles = arr(risk.roles, "roles");
          for (const role of ["orchestrator", "em"]) {
            j.expect(riskRoles.includes(role), `claim_at_risk must address ${role}`);
          }
          const riskForecast = rec(risk.forecast, "claim_at_risk forecast");
          j.expect(
            typeof riskForecast.breachAt === "string" &&
              Date.parse(riskForecast.breachAt) > Date.now(),
            "claim_at_risk names a breach still ahead"
          );
          const riskNext = parseNextActions(risk.next, "claim_at_risk next");
          j.expect(
            riskNext.some((na) => na.args.action === "release_task" && na.effect === "write"),
            "claim_at_risk offers to hand the claim back"
          );
          await checkNextActions(ctx, riskNext, "claim_at_risk next", { execute: false });
        }
      );

      await j.step(
        "past the limit the warnings hand over: agent_stale is raised for the holder, agent_stale_soon and claim_at_risk are gone",
        async () => {
          await sleep(Math.max(0, beatAt + STALE_AFTER_MS - Date.now()));
          const types = ["agent_stale", "agent_stale_soon", "claim_at_risk"];
          await pollUntil(
            "agent_stale replaces the warnings",
            () => read("orchestrator", types),
            (found) =>
              insightCovering(found, "agent_stale", fx.holder.agentId) !== undefined &&
              insightCovering(found, "agent_stale_soon", fx.holder.agentId) === undefined &&
              insightAbout(found, "claim_at_risk", `#${fx.stale.number}`) === undefined,
            { timeoutMs: 60_000, everyMs: 4_000 }
          );
          await guard.restore(ctx.client);
          const record = await agentRecord(ctx, fx.holder.agentId);
          j.equal(
            record?.currentTaskId,
            String(fx.stale.number),
            "warnings change nothing: the claim is still held"
          );
        }
      );
    } finally {
      await guard.restore(ctx.client);
      await teardown(ctx, held, agentIds, issueNumbers);
      if (milestoneNumber !== undefined) {
        await send(ctx, "manage_milestones", {
          action: "delete",
          milestoneId: String(milestoneNumber),
        }).catch(() => undefined);
      }
    }
  },
});
