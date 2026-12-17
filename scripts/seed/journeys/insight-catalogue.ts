import { PRESET_TOOLS } from "../../../src/infrastructure/tools/compound/tool-presets";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { gh, githubToken, openPullRequest } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, sleep, stepKey, tagged } from "../runtime/util";
import { need } from "../state";
import {
  coverageProblems,
  provisionExtras,
  setCiStatus,
  skippedTypes,
} from "./insight-catalogue-fixtures";
import {
  act,
  arr,
  boardFields,
  boardStatusIs,
  bodyWithCriteria,
  checkNextActions,
  createIssue,
  dataOf,
  ensureLabel,
  entity,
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
  str,
  teardown,
} from "./support";

const JOURNEY = "insight-catalogue";

/**
 * An expected call arg that may name any registered agent: the product proposes SOME reviewer
 * (reviewer-role agents are interchangeable for the review queue), so only its shape is asserted.
 */
const ANY_AGENT = "<any registered agent>";
const DAY_MS = 86_400_000;

/**
 * Thresholds the rows are judged against. They mirror DEFAULT_INSIGHT_THRESHOLDS
 * (src/domain/insights/thresholds.ts); the evidence of every insight carries the
 * threshold it was measured against, so a drift in the product shows as a failed row, not as a
 * stale constant here.
 */
const THRESHOLDS = {
  /** In-progress items per owner above which the owner is overloaded. */
  wipLimit: 5,
  /** Burn risk fires at this used fraction when the budget names no warning fraction. */
  budgetWarnFraction: 0.8,
  /** Milestone slip (days) beyond which a late projection is off_track rather than at_risk. */
  milestoneAtRiskSlipDays: 3,
} as const;

/**
 * Aged detectors cannot be proven on a fresh run at their default ages (GitHub cannot backdate
 * an issue), so the journey sets these team-policy thresholds (in days, about 9 seconds) for its
 * own run and restores the previous overrides in `finally`.
 */
const SHORT_AGE_DAYS = 0.0001;
const SHORT_THRESHOLDS = {
  stalledItemDays: SHORT_AGE_DAYS,
  prdUnplannedDays: SHORT_AGE_DAYS,
  unownedReadyMaxAgeDays: SHORT_AGE_DAYS,
  /** An in-progress item minutes old is an outlier against samples closed within seconds. */
  cycleTimeMinAgeDays: SHORT_AGE_DAYS,
  /**
   * Nothing closed in the last 9 seconds against items closed earlier today: a throughput drop.
   * The baseline window is one day and needs one item a week (the seed closes six).
   */
  throughputRecentDays: SHORT_AGE_DAYS,
  throughputBaselineDays: 1,
  throughputMinBaselinePerWeek: 1,
  prStaleDays: SHORT_AGE_DAYS,
  /** A claim older than about a second and without a PR does not progress. */
  claimWithoutProgressMinutes: 0.02,
  /** Pressure fires at or below the whole limit, i.e. always: a scratch token cannot be drained. */
  rateLimitLowFraction: 1,
  backlogStaleDays: SHORT_AGE_DAYS,
} as const;

/** Engineers count as stale after this many minutes of silence while the policy override is in force. */
const STALE_LIMIT_MINUTES = 0.25;
/** Silence is reported in whole minutes, so one full minute must pass for it to reach the limit. */
const STALE_SILENCE_MS = 65_000;

const EVERGREEN_PRD_LABEL = "seed-evergreen-prd";

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

interface FixtureIssue {
  number: number;
  nodeId: string;
  title: string;
}

/** One call of an insight's `next`: the tool, and the args it must at least carry. */
interface ExpectedCall {
  tool: string;
  args: Json;
}

/** Evidence the insight must carry: a number at least `atLeast`, or at least its own threshold. */
type EvidenceRule =
  | { metric: string; atLeast: number }
  | { metric: string; atThreshold: true }
  /** The evidence names exactly this threshold (the team override the journey set). */
  | { metric: string; thresholdEquals: number }
  /** A non-numeric reading: its value and/or its threshold must equal these. */
  | { metric: string; exact: { value?: unknown; threshold?: unknown } };

/**
 * One catalogue row: an insight type, the fixture that must raise it, and what it must say.
 * Aged insights (stalled item, unplanned PRD) are provoked by short team-policy thresholds the
 * journey sets for its own run, since GitHub cannot backdate issues.
 */
interface Row {
  type: string;
  /** Where the state that raises it is created (named in failures). */
  where: string;
  projectId: string;
  subjectKind: string;
  /** The subject's ref, or the agent id the fleet verdict must cover. */
  subjectRef: string;
  covers?: boolean;
  /** Roles that must each see it, and roles that must not. */
  roles: string[];
  notRoles: string[];
  evidence: EvidenceRule[];
  /** Refs the insight must name among its related subjects. */
  related?: string[];
  /** The leading calls of `next`, in order. */
  next: ExpectedCall[];
  /** The forecast must name a breach later than this. */
  forecastAfter?: string;
  /** Agent the worker-role digest is scoped to. */
  workerAgentId?: string;
  /** Runs before the digest is read (changes state the row depends on). */
  before?: () => Promise<void>;
  /** Removes the condition (with the insight's own `next` where it names the fix); the insight must then leave the digest. */
  clear?: (next: NextAction[]) => Promise<void>;
  /** The lead call is checked against the spec but not sent (the journey's own short thresholds make its args unsendable). */
  noExecuteLead?: boolean;
}

/**
 * Role: PM / EM reading the digest. Every insight type the seed can provoke is checked against a
 * fixture whose truth the test knows: it fires, for the roles it is meant for, with evidence at
 * or beyond its threshold, and its first call goes to the tool that fixes it.
 *
 * Fixtures live in a dedicated project (nothing else on its board), except the two milestone
 * rows, whose state is created by the labels-milestones domain on the seed board.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project"],
  // The agent_stale row lowers the team-wide engineer stale limit for the whole run window.
  serial: true,
  // About 35 rows, each reading the digest for several roles with a fresh snapshot, plus fixtures.
  estimatePoints: 700,
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const mainProjectId = need(ctx.shared, "project.id");
    const overdue = need(ctx.shared, "slip.overdue");
    const tight = need(ctx.shared, "slip.tight");
    const label = `journey:${JOURNEY}-${ctx.runId}`;
    const reviewLabel = `journey:${JOURNEY}-review-${ctx.runId}`;
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    let staleLimitChanged = false;
    let thresholdsChanged = false;

    const policyEngineerLimit = async (): Promise<number | null> => {
      const report = await entity(ctx, "system", { action: "policy" });
      const stale = rec(rec(report.stale, "policy.stale").insightsAndBriefs, "insightsAndBriefs");
      const engineer = rec(stale.perRole, "perRole").engineer;
      return typeof engineer === "number" ? engineer : null;
    };
    let originalEngineerLimit: number | null = null;
    /** The team's own override of each short-aged threshold (null: none, the default applies). */
    const originalThresholds: Record<string, number | null> = {};

    const policyThresholdOverrides = async (): Promise<Record<string, number | null>> => {
      const report = await entity(ctx, "system", { action: "policy" });
      const thresholds = rec(
        rec(report.team, "policy.team").insightThresholds,
        "insightThresholds"
      );
      const effective = rec(thresholds.effective, "effective");
      const overridden = arr(thresholds.overridden, "overridden");
      return Object.fromEntries(
        Object.keys(SHORT_THRESHOLDS).map((key) => {
          const value = effective[key];
          return [key, overridden.includes(key) && typeof value === "number" ? value : null];
        })
      );
    };

    try {
      const fx = await j.step(
        "setup: a project holding every fixture (sprint behind, overloaded owner, blocked chain, unowned P0, quiet in-progress item, submitted work, budgets)",
        async () => {
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          await ensureLabel(
            ctx,
            reviewLabel,
            `Seed journey ${JOURNEY} review task, run ${ctx.runId}`
          );

          const created = dataOf(
            await act(ctx, "manage_project", {
              action: "create",
              title: tagged(ctx, "Insight catalogue fixtures"),
              description: `Fixtures for the insight catalogue journey, seed ${ctx.runId}`,
            }),
            "manage_project/create"
          );
          const projectId = str(created.id, "catalogue project id");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "project",
            id: projectId,
            cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
          });
          await act(ctx, "manage_project", {
            action: "create_field",
            projectId,
            name: "Priority",
            type: "single_select",
            options: [{ name: "P0" }, { name: "P1" }, { name: "P2" }],
            idempotencyKey: stepKey(ctx, `${JOURNEY}-field-priority`),
          });
          await act(ctx, "agent_manage", { action: "setup_fields", projectId });
          const { items: fields } = await listAll(ctx, "manage_project", {
            action: "list_fields",
            projectId,
            view: "detail",
          });
          const fieldIds: Record<string, string> = {};
          for (const field of fields) {
            if (typeof field.name === "string" && typeof field.id === "string") {
              fieldIds[field.name] = field.id;
            }
          }
          for (const name of ["Status", "Priority"]) {
            if (!fieldIds[name]) {
              throw new Error(
                `catalogue project has no ${name} field; fields: ${Object.keys(fieldIds).join(", ")}`
              );
            }
          }

          const login = str(
            rec(await gh(await githubToken(), "GET", "/user"), "authenticated user").login,
            "token login"
          );
          const mk = async (
            step: string,
            title: string,
            labels: string[] = [label],
            extra: Json = {}
          ) => {
            const issue = await createIssue(
              ctx,
              JOURNEY,
              step,
              title,
              bodyWithCriteria("Insight catalogue fixture."),
              labels,
              extra
            );
            issueNumbers.push(issue.number);
            return issue;
          };

          // Overloaded owner: six items in progress, all assigned to the same login, all in the
          // sprint that is mostly over.
          const wip: FixtureIssue[] = [];
          for (let i = 1; i <= THRESHOLDS.wipLimit + 1; i++) {
            wip.push(await mk(`wip-${i}`, `Catalogue WIP ${i}`, [label], { assignees: [login] }));
          }
          // A dependency chain: root <- blocked1 <- blocked2.
          const root = await mk("chain-root", "Catalogue chain root");
          const blocked1 = await mk("chain-1", "Catalogue chain step 1");
          const blocked2 = await mk("chain-2", "Catalogue chain step 2");
          for (const [blocked, blocker] of [
            [blocked1, root],
            [blocked2, blocked1],
          ] as const) {
            await act(ctx, "manage_issues", {
              action: "add_blocker",
              issueId: String(blocked.number),
              blockingIssueId: String(blocker.number),
            });
          }
          // The only ready, unassigned item of the board: a P0.
          const ready = await mk("ready-p0", "Catalogue P0 refund hotfix");
          // In progress, unassigned, unclaimed, and untouched: stalled once it is old enough.
          const quiet = await mk("quiet", "Catalogue quiet in-progress item");
          // Work that is submitted for review.
          const review = await mk("review", "Catalogue submitted work", [reviewLabel]);

          // Everything on the board, then the fields.
          const everything = [...wip, root, blocked1, blocked2, ready, quiet, review];
          const itemIds = new Map<number, string>();
          for (const issue of everything) {
            const added = dataOf(
              await act(ctx, "manage_project", {
                action: "add_item",
                projectId,
                contentId: issue.nodeId,
                contentType: "issue",
              }),
              `add_item #${issue.number}`
            );
            const itemId = str(added.id, `item id of #${issue.number}`);
            itemIds.set(issue.number, itemId);
            ctx.manifest.record({
              domain: `journey:${JOURNEY}`,
              kind: "project-item",
              id: itemId,
              number: issue.number,
              nodeId: itemId,
            });
          }
          const wanted = new Set(everything.map((i) => i.nodeId));
          await pollUntil(
            "catalogue board lists every fixture",
            async () => {
              const { items } = await listAll(ctx, "manage_project", {
                action: "list_items",
                projectId,
                limit: 100,
              });
              return new Set(
                items.flatMap((item) =>
                  typeof item.contentId === "string" ? [item.contentId] : []
                )
              );
            },
            (seen) => [...wanted].every((n) => seen.has(n)),
            { initialDelayMs: 3_000 }
          );
          const setField = async (issue: { number: number }, fieldName: string, value: string) => {
            await act(ctx, "manage_project", {
              action: "set_field_value",
              projectId,
              itemId: itemIds.get(issue.number),
              fieldId: fieldIds[fieldName],
              value,
            });
          };
          for (const issue of wip) await setField(issue, "Status", "In Progress");
          await setField(quiet, "Status", "In Progress");
          await setField(ready, "Status", "Todo");
          await setField(ready, "Priority", "P0");

          // The sprint began eight days ago and ends in five: more than half over.
          const sprint = dataOf(
            await act(ctx, "manage_sprints", {
              action: "create",
              projectId,
              title: tagged(ctx, "Catalogue Sprint (mostly elapsed)"),
              description: `Seed ${ctx.runId}: more than half over, nothing closed`,
              startDate: isoDay(-8),
              endDate: isoDay(5),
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
            issueIds: wip.map((i) => String(i.number)),
          });

          // Agents: an idle engineer, a reviewer, an author, a budget holder.
          const idle = await registerAgent(ctx, JOURNEY, "idle", "engineer");
          const reviewer = await registerAgent(ctx, JOURNEY, "reviewer", "reviewer");
          const author = await registerAgent(ctx, JOURNEY, "author", "engineer");
          const spender = await registerAgent(ctx, JOURNEY, "spender", "engineer", {
            budgetTokens: 10_000,
          });
          agentIds.push(idle.agentId, reviewer.agentId, author.agentId, spender.agentId);

          // The author submits the review task with a PR that closes it.
          const claim = dataOf(
            await act(ctx, "agent_work", {
              action: "checkout_task",
              agentId: author.agentId,
              projectId,
              labels: [reviewLabel],
              strategy: "oldest_first",
            }),
            "author checkout"
          );
          held.push({ agentId: author.agentId, taskId: String(claim.issueNumber) });
          if (claim.issueNumber !== review.number) {
            throw new Error(
              `the author claimed #${String(claim.issueNumber)}, expected the review fixture #${review.number}`
            );
          }
          const pr = await openPullRequest(ctx, JOURNEY, review.number, "review");
          await handOverForReview(ctx, author, review.number, {
            prNumber: pr.prNumber,
            branch: pr.branch,
          });
          await boardStatusIs(ctx, projectId, review, "review");

          // The quiet item must really show as in progress before its absence means anything.
          await pollUntil(
            "board shows the in-progress fixtures",
            () => boardFields(ctx, projectId, [quiet.nodeId, ...wip.map((i) => i.nodeId)]),
            (fields) =>
              [quiet, ...wip].every((i) => {
                const status = fields.get(i.nodeId)?.Status ?? fields.get(i.nodeId)?.status;
                return typeof status === "string" && /progress/i.test(status);
              }),
            { timeoutMs: 45_000, everyMs: 3_000 }
          );

          return {
            projectId,
            login,
            sprintId,
            root,
            blocked: [blocked1, blocked2],
            ready,
            quiet,
            review,
            idle,
            reviewer,
            author,
            spender,
            reviewPr: pr.prNumber,
          };
        }
      );
      j.expect(fx, "setup failed; no row can be judged");
      if (!fx) return;
      const { projectId } = fx;

      // PRD planned from nothing: an evergreen PRD that is kept across runs so it can age. It is
      // the only fixture of this journey that is not cleaned up, by design.
      const evergreen = await j.step(
        "setup: the evergreen PRD without tasks (kept across runs so it can age)",
        async () => {
          const found = await listAll(ctx, "manage_issues", {
            action: "list",
            status: "open",
            labels: [EVERGREEN_PRD_LABEL],
            limit: 10,
          });
          let number = found.items
            .map((i) => i.number)
            .filter((n): n is number => typeof n === "number")
            .sort((a, b) => a - b)[0];
          if (number === undefined) {
            await send(ctx, "manage_labels", {
              action: "create",
              name: EVERGREEN_PRD_LABEL,
              color: "5319e7",
              description: "Seed fixture: a PRD that is deliberately never planned",
            });
            const made = dataOf(
              await act(ctx, "manage_issues", {
                action: "create",
                title: "Seed evergreen PRD (never planned on purpose)",
                description:
                  "Kept open by the seed's insight-catalogue journey so prd_unplanned can be judged against real age. Do not plan or close.",
                labels: ["prd", EVERGREEN_PRD_LABEL],
              }),
              "evergreen PRD create"
            );
            number = int(made.number, "evergreen PRD number");
          }
          const issue = rec(
            await gh(
              await githubToken(),
              "GET",
              `/repos/${ctx.owner}/${ctx.repo}/issues/${number}`
            ),
            "evergreen PRD"
          );
          const createdAt = Date.parse(str(issue.created_at, "evergreen created_at"));
          return { number, ageDays: (Date.now() - createdAt) / DAY_MS };
        }
      );
      j.expect(evergreen, "the evergreen PRD could not be set up");
      if (!evergreen) return;

      originalEngineerLimit = await policyEngineerLimit();

      await j.step(
        `setup: short team insight thresholds (${Object.entries(SHORT_THRESHOLDS)
          .map(([key, value]) => `${key}=${value}`)
          .join(", ")}) on the seed's own policy`,
        async () => {
          Object.assign(originalThresholds, await policyThresholdOverrides());
          thresholdsChanged = true;
          // update_policy is a write: the effective policy is its outcome's `data`.
          const report = dataOf(
            await act(ctx, "system", {
              action: "update_policy",
              insights: { thresholds: { ...SHORT_THRESHOLDS } },
            }),
            "update_policy"
          );
          const effective = rec(
            rec(report.team, "team").insightThresholds,
            "insightThresholds"
          ).effective;
          for (const [key, days] of Object.entries(SHORT_THRESHOLDS)) {
            j.equal(rec(effective, "effective")[key], days, `policy reports ${key} as ${days}`);
          }
        }
      );

      const extras = await j.step(
        "setup: second-pass fixtures (closed samples, a dependency cycle, a claim without a PR, a drifted claim, work rejected twice, an open PR)",
        () =>
          provisionExtras(ctx, {
            projectId,
            reviewer: fx.reviewer,
            readyNumber: fx.ready.number,
            track: { issueNumbers, held, agentIds },
          })
      );
      j.expect(extras, "second-pass fixture setup failed; its rows cannot be judged");
      if (!extras) return;
      const cycle = "a" in extras.cycle ? extras.cycle : undefined;
      const reviewPr = fx.reviewPr;
      const ciPr = extras.ciPr.prNumber;
      const claimed = extras.claimed;
      const callOf = (next: NextAction[], tool: string, action: string): NextAction => {
        const call = next.find((c) => c.tool === tool && c.args.action === action);
        j.expect(call !== undefined, `no ${tool}.${action} in next ${JSON.stringify(next)}`);
        return call as NextAction;
      };

      // ---- the table ---------------------------------------------------------------------
      const chainRoot = `#${fx.root.number}`;
      const rows: Row[] = [
        {
          type: "milestone_at_risk",
          where: "labels-milestones: milestone due 3 days ago with 2 open issues",
          projectId: mainProjectId,
          subjectKind: "milestone",
          subjectRef: String(overdue.milestone.number),
          roles: ["exec", "pm", "em"],
          notRoles: ["reviewer"],
          evidence: [
            { metric: "slip_days", atLeast: 3 },
            { metric: "open_issues", atLeast: overdue.issues.length },
          ],
          next: [
            {
              tool: "manage_milestones",
              args: { action: "get_metrics", milestoneId: String(overdue.milestone.number) },
            },
          ],
        },
        {
          type: "milestone_at_risk",
          where: "labels-milestones: milestone due in 5 days, 5 open and 1 closed on the board",
          projectId: mainProjectId,
          subjectKind: "milestone",
          subjectRef: String(tight.milestone.number),
          roles: ["exec", "pm", "em"],
          notRoles: ["reviewer"],
          evidence: [
            { metric: "slip_days", atLeast: THRESHOLDS.milestoneAtRiskSlipDays },
            { metric: "open_issues", atLeast: tight.open.length },
            { metric: "throughput_per_day", atLeast: 0.01 },
          ],
          forecastAfter: tight.milestone.dueOn,
          next: [
            {
              tool: "manage_milestones",
              args: { action: "get_metrics", milestoneId: String(tight.milestone.number) },
            },
            {
              tool: "manage_milestones",
              args: { action: "update", milestoneId: String(tight.milestone.number) },
            },
          ],
        },
        {
          type: "sprint_off_track",
          where: "setup: sprint begun 8 days ago, 6 items in scope, none closed",
          projectId,
          subjectKind: "sprint",
          subjectRef: fx.sprintId,
          roles: ["pm", "em"],
          notRoles: ["exec", "reviewer"],
          evidence: [
            { metric: "behind_ideal", atThreshold: true },
            { metric: "projected_spill", atLeast: 1 },
            { metric: "days_left", atLeast: 1 },
          ],
          next: [
            {
              tool: "analytics",
              args: { action: "sprint_burndown", projectId, sprintId: fx.sprintId },
            },
          ],
        },
        {
          type: "unowned_ready_work",
          where: "setup: one unassigned P0 item in Todo while an engineer sits idle",
          projectId,
          subjectKind: "project",
          subjectRef: projectId,
          roles: ["orchestrator", "em", "pm"],
          notRoles: ["exec", "reviewer"],
          evidence: [
            { metric: "unowned_ready_items", atLeast: 1 },
            { metric: "idle_agents", atLeast: 1 },
            {
              metric: "oldest_age_days",
              thresholdEquals: SHORT_THRESHOLDS.unownedReadyMaxAgeDays,
            },
          ],
          related: [`#${fx.ready.number}`],
          next: [{ tool: "agent_manage", args: { action: "smart_assign", dryRun: true } }],
        },
        {
          type: "prd_unplanned",
          where: `evergreen PRD #${evergreen.number} (no sub-issues, never planned), ${evergreen.ageDays.toFixed(1)}d old`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${evergreen.number}`,
          roles: ["pm"],
          notRoles: ["em", "reviewer"],
          evidence: [
            { metric: "age_days", thresholdEquals: SHORT_THRESHOLDS.prdUnplannedDays },
            { metric: "linked_tasks", atLeast: 0 },
          ],
          next: [
            {
              tool: "ai_generate",
              args: { action: "generate_tasks", prd: String(evergreen.number) },
            },
          ],
        },
        {
          type: "stalled_item",
          where: "setup: in-progress, unassigned, unclaimed item created minutes ago",
          projectId,
          subjectKind: "issue",
          subjectRef: `#${fx.quiet.number}`,
          roles: ["em", "pm"],
          notRoles: ["exec", "reviewer"],
          evidence: [{ metric: "idle_days", thresholdEquals: SHORT_THRESHOLDS.stalledItemDays }],
          next: [
            { tool: "manage_issues", args: { action: "get", issueId: String(fx.quiet.number) } },
          ],
        },
        {
          type: "wip_overload",
          where: "setup: six in-progress items assigned to the token's login",
          projectId,
          subjectKind: "agent",
          subjectRef: fx.login,
          roles: ["em", "orchestrator"],
          notRoles: ["exec", "reviewer"],
          evidence: [{ metric: "in_progress_items", atThreshold: true }],
          next: [
            {
              tool: "manage_issues",
              args: { action: "list", assignee: fx.login, status: "open" },
            },
          ],
        },
        {
          type: "blocked_chain",
          where: "setup: three issues, each blocked by the one before",
          projectId,
          subjectKind: "issue",
          subjectRef: chainRoot,
          roles: ["pm", "em", "orchestrator"],
          notRoles: ["exec", "reviewer"],
          evidence: [{ metric: "blocked_items", atLeast: 2 }],
          related: fx.blocked.map((b) => `#${b.number}`),
          next: [
            { tool: "manage_issues", args: { action: "get", issueId: String(fx.root.number) } },
          ],
        },
        {
          type: "review_pending",
          where: "setup: the author submitted a task with a closing PR",
          projectId,
          subjectKind: "project",
          subjectRef: projectId,
          roles: ["reviewer"],
          notRoles: ["pm", "em"],
          evidence: [{ metric: "awaiting_review", atLeast: 1 }],
          related: [`#${fx.review.number}`],
          next: [
            {
              tool: "agent_work",
              args: {
                action: "checkout_task",
                agentId: ANY_AGENT,
                projectId,
                reviewQueue: true,
              },
            },
          ],
        },
        {
          type: "budget_burn_risk",
          where: "setup: an agent with a 10,000-token budget spends 8,500",
          projectId,
          subjectKind: "agent",
          subjectRef: fx.spender.agentId,
          roles: ["orchestrator", "em", "worker"],
          notRoles: ["pm", "reviewer"],
          evidence: [
            { metric: "used_fraction", atThreshold: true },
            { metric: "tokens_used", atLeast: 8_500 },
          ],
          workerAgentId: fx.spender.agentId,
          before: async () => {
            await act(ctx, "agent_manage", {
              action: "record_usage",
              agentId: fx.spender.agentId,
              tokensUsed: 8_500,
            });
          },
          next: [
            { tool: "agent_manage", args: { action: "get_budget", agentId: fx.spender.agentId } },
          ],
        },
        {
          type: "budget_exhausted",
          where: "setup: the same agent spends past its 10,000 tokens",
          projectId,
          subjectKind: "agent",
          subjectRef: fx.spender.agentId,
          roles: ["orchestrator", "em", "pm"],
          notRoles: ["reviewer", "exec"],
          evidence: [
            { metric: "used_fraction", atThreshold: true },
            { metric: "tokens_used", atLeast: 10_000 },
          ],
          before: async () => {
            await act(ctx, "agent_manage", {
              action: "record_usage",
              agentId: fx.spender.agentId,
              tokensUsed: 2_000,
            });
          },
          next: [
            { tool: "agent_manage", args: { action: "get_budget", agentId: fx.spender.agentId } },
            {
              tool: "agent_manage",
              args: { action: "set_budget", agentId: fx.spender.agentId },
            },
          ],
        },
        {
          type: "agent_stale",
          where: `setup: the idle engineer is silent past a ${STALE_LIMIT_MINUTES}-minute engineer limit`,
          projectId,
          subjectKind: "project",
          subjectRef: fx.idle.agentId,
          covers: true,
          roles: ["orchestrator", "em"],
          notRoles: ["pm", "reviewer"],
          evidence: [
            { metric: "stale_agents", atLeast: 1 },
            { metric: "longest_silent_minutes", atThreshold: true },
          ],
          before: async () => {
            await act(ctx, "system", {
              action: "update_policy",
              stale: { perRole: { engineer: STALE_LIMIT_MINUTES } },
            });
            staleLimitChanged = true;
            await sleep(STALE_SILENCE_MS);
          },
          // The sweep is previewed before it is applied; the exact args depend on how many agents
          // of the fleet are stale, the tool and the dry run do not.
          next: [{ tool: "agent_manage", args: { dryRun: true } }],
        },
      ];

      const extraRows: Row[] = [
        {
          type: "cycle_time_outlier",
          where:
            "setup: six issues created and closed within seconds; the quiet item is minutes old",
          projectId,
          subjectKind: "issue",
          subjectRef: `#${fx.quiet.number}`,
          roles: ["em", "orchestrator"],
          notRoles: ["exec", "pm", "reviewer"],
          evidence: [
            { metric: "age_days", atThreshold: true },
            { metric: "closed_samples", atLeast: 5 },
          ],
          next: [
            { tool: "manage_issues", args: { action: "get", issueId: String(fx.quiet.number) } },
          ],
        },
        {
          type: "throughput_drop",
          where: "setup: six items closed seconds ago, none in the last 9 seconds (short windows)",
          projectId,
          subjectKind: "project",
          subjectRef: projectId,
          roles: ["exec", "pm", "em"],
          notRoles: ["reviewer", "orchestrator"],
          evidence: [
            { metric: "drop_fraction", atThreshold: true },
            { metric: "closed_per_week_baseline", atLeast: 1 },
          ],
          next: [{ tool: "analytics", args: { action: "throughput", projectId } }],
          // The product asks for sinceDays = recent + baseline (1.0001 under the short windows).
          noExecuteLead: true,
        },
        {
          type: "backlog_stale",
          where: "setup: five or more open unscheduled items untouched for the short stale window",
          projectId,
          subjectKind: "project",
          subjectRef: projectId,
          roles: ["pm"],
          notRoles: ["exec", "em", "orchestrator", "reviewer"],
          evidence: [{ metric: "stale_items", atThreshold: true }],
          next: [{ tool: "manage_issues", args: { action: "list", status: "open" } }],
        },
        ...(cycle
          ? [
              {
                type: "dependency_cycle",
                where: `setup: #${cycle.a.number} and #${cycle.b.number} each block the other`,
                projectId,
                subjectKind: "issue",
                subjectRef: `#${cycle.a.number}`,
                roles: ["pm", "em", "orchestrator"],
                notRoles: ["exec", "reviewer"],
                evidence: [{ metric: "cycle_length", atLeast: 2 }],
                related: [`#${cycle.b.number}`],
                next: [
                  {
                    tool: "manage_issues",
                    args: {
                      action: "list_dependencies",
                      issueId: String(cycle.a.number),
                      dependencyDirection: "blocked_by",
                    },
                  },
                  {
                    tool: "manage_issues",
                    args: {
                      action: "remove_blocker",
                      issueId: String(cycle.a.number),
                      blockingIssueId: String(cycle.b.number),
                    },
                  },
                ],
                // The insight's own fix: break the edge it names.
                clear: async (next: NextAction[]) => {
                  const fix = callOf(next, "manage_issues", "remove_blocker");
                  await act(ctx, fix.tool, fix.args);
                },
              } satisfies Row,
            ]
          : []),
        {
          type: "agent_blocked",
          where: `setup: ${claimed.agent.name} holds #${claimed.issue.number} and reports blocked`,
          projectId,
          subjectKind: "agent",
          subjectRef: claimed.agent.agentId,
          roles: ["orchestrator", "em", "pm"],
          notRoles: ["exec", "reviewer"],
          evidence: [{ metric: "blocked_for_minutes", thresholdEquals: 120 }],
          before: async () => {
            await act(ctx, "agent_work", {
              action: "heartbeat",
              agentId: claimed.agent.agentId,
              status: "blocked",
              taskId: String(claimed.issue.number),
              blockerDescription: "Waiting on the limits table schema (seed)",
            });
          },
          next: [
            {
              tool: "manage_issues",
              args: { action: "get", issueId: String(claimed.issue.number) },
            },
          ],
        },
        {
          type: "claim_without_progress",
          where: `setup: ${claimed.agent.name} claimed #${claimed.issue.number}, no PR, claim older than the short window`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${claimed.issue.number}`,
          roles: ["orchestrator", "em"],
          notRoles: ["pm", "exec", "reviewer"],
          evidence: [
            {
              metric: "claim_age_minutes",
              thresholdEquals: SHORT_THRESHOLDS.claimWithoutProgressMinutes,
            },
            { metric: "linked_pull_requests", atLeast: 0 },
          ],
          next: [
            {
              tool: "agent_work",
              args: { action: "check_work_status", taskId: String(claimed.issue.number) },
            },
            {
              tool: "agent_work",
              args: {
                action: "release_task",
                agentId: claimed.agent.agentId,
                taskId: String(claimed.issue.number),
              },
            },
          ],
          // The insight's own fix: release the claim so another agent can take it.
          clear: async (next: NextAction[]) => {
            const fix = callOf(next, "agent_work", "release_task");
            await act(ctx, fix.tool, fix.args);
          },
        },
        {
          type: "registry_drift",
          where: `setup: the registry holds #${extras.drift.issue.number} for ${extras.drift.agent.name}, the board's claim was cleared`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${extras.drift.issue.number}`,
          roles: ["orchestrator", "em"],
          notRoles: ["pm", "exec", "reviewer"],
          evidence: [
            { metric: "registry_holder", exact: { value: extras.drift.agent.agentId } },
            { metric: "board_holder", exact: { value: "none" } },
          ],
          next: [{ tool: "agent_manage", args: { action: "cleanup_registry", dryRun: true } }],
          // The insight's own fix: release the registry claim so the board is the single truth.
          clear: async (next: NextAction[]) => {
            const fix = callOf(next, "agent_work", "release_task");
            await act(ctx, fix.tool, fix.args);
          },
        },
        {
          type: "rejection_loop",
          where: `setup: #${extras.rework.issue.number} rejected twice by the reviewer, open again`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${extras.rework.issue.number}`,
          roles: ["pm", "em", "orchestrator"],
          notRoles: ["exec", "reviewer"],
          evidence: [{ metric: "rejections", atThreshold: true }],
          next: [
            {
              tool: "manage_issues",
              args: { action: "list_comments", issueNumber: extras.rework.issue.number },
            },
            {
              tool: "agent_manage",
              args: { action: "decompose_task", taskId: String(extras.rework.issue.number) },
            },
          ],
        },
        {
          type: "rate_limit_pressure",
          where:
            "team threshold rateLimitLowFraction = 1: any remaining budget is at or below the limit",
          projectId,
          subjectKind: "repo",
          subjectRef: `${ctx.owner}/${ctx.repo}`,
          roles: ["em", "orchestrator"],
          notRoles: ["exec", "pm", "reviewer"],
          evidence: [{ metric: "graphql_remaining", atLeast: 0 }],
          next: [{ tool: "system", args: { action: "health_check" } }],
        },
        {
          type: "pr_stale",
          where: `setup: PR #${ciPr} open and untouched past the short stale window`,
          projectId,
          subjectKind: "pr",
          subjectRef: `#${ciPr}`,
          roles: ["reviewer", "em"],
          notRoles: ["exec", "pm"],
          evidence: [
            { metric: "idle_days", thresholdEquals: SHORT_THRESHOLDS.prStaleDays },
            { metric: "review_decision", exact: {} },
          ],
          next: [{ tool: "manage_prs", args: { action: "get", pullNumber: ciPr } }],
        },
        {
          type: "pr_ci_red",
          where: `REST commit status seed/ci = failure on the head of PR #${ciPr}, which closes no issue`,
          projectId,
          subjectKind: "pr",
          subjectRef: `#${ciPr}`,
          roles: ["reviewer", "em"],
          notRoles: ["exec", "pm"],
          evidence: [{ metric: "ci_state", exact: { threshold: "success" } }],
          before: () => setCiStatus(ctx, ciPr, "failure"),
          next: [{ tool: "manage_prs", args: { action: "get", pullNumber: ciPr } }],
          clear: () => setCiStatus(ctx, ciPr, "success"),
        },
        {
          type: "work_product_failing",
          where: `REST commit status seed/ci = failure on PR #${reviewPr}, whose task #${fx.review.number} awaits review`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${fx.review.number}`,
          roles: ["reviewer", "orchestrator", "worker"],
          notRoles: ["exec", "pm", "em"],
          evidence: [{ metric: "pr_ci_state", exact: { threshold: "success" } }],
          related: [`#${reviewPr}`],
          workerAgentId: fx.author.agentId,
          before: () => setCiStatus(ctx, reviewPr, "failure"),
          next: [
            {
              tool: "agent_work",
              args: { action: "validate_work_product", taskId: String(fx.review.number) },
            },
            { tool: "manage_prs", args: { action: "get", pullNumber: reviewPr } },
          ],
          // A green CI also lets the merge of the next row through.
          clear: () => setCiStatus(ctx, reviewPr, "success"),
        },
        {
          type: "pr_merged_unsettled",
          where: `PR #${reviewPr} is merged while ${fx.author.name} still holds #${fx.review.number} in review`,
          projectId,
          subjectKind: "issue",
          subjectRef: `#${fx.review.number}`,
          roles: ["reviewer", "orchestrator", "worker"],
          notRoles: ["exec", "pm", "em"],
          evidence: [{ metric: "hours_since_merge", atLeast: 0 }],
          workerAgentId: fx.author.agentId,
          before: async () => {
            await act(ctx, "manage_prs", {
              action: "merge",
              pullNumber: reviewPr,
              mergeMethod: "squash",
            });
          },
          next: [
            {
              tool: "agent_work",
              args: { action: "approve_task", taskId: String(fx.review.number) },
            },
          ],
        },
      ];
      // The stale-agent row lowers the team's stale limit for everyone: it runs last.
      const staleRow = rows.pop() as Row;
      rows.push(...extraRows, staleRow);

      const digest = (row: Row, role: string) =>
        insightItems(ctx, row.projectId, {
          role,
          types: [row.type],
          ...(role === "worker" && row.workerAgentId ? { agentId: row.workerAgentId } : {}),
        });
      const find = (row: Row, items: readonly Json[]): Json | undefined =>
        row.covers
          ? insightCovering(items, row.type, row.subjectRef)
          : insightAbout(items, row.type, row.subjectRef);

      const ranTypes = new Set<string>();
      for (const row of rows) {
        const title = `${row.type}${row.type === "milestone_at_risk" ? ` (${row.subjectRef === String(overdue.milestone.number) ? "overdue" : "due in 5 days"})` : ""}: raised for the right roles with evidence and the right first call`;
        await j.step(`Insight: ${title}`, async () => {
          await row.before?.();
          const first = row.roles[0] as string;

          const items = await pollUntil(
            `${row.type} raised for ${first} (${row.where})`,
            () => digest(row, first),
            (found) => find(row, found) !== undefined,
            { timeoutMs: 45_000, everyMs: 3_000 }
          );
          const hit = rec(find(row, items), `${row.type} insight`);

          // Subject and roles.
          if (!row.covers) {
            j.equal(
              rec(hit.subject, "subject").kind,
              row.subjectKind,
              `${row.type}: kind of the subject`
            );
          } else {
            j.expect(
              arr(hit.agentIds, "agentIds").includes(row.subjectRef),
              `${row.type} must cover agent ${row.subjectRef}`
            );
          }
          const roles = arr(hit.roles, "roles");
          for (const role of row.roles) {
            j.expect(
              roles.includes(role),
              `${row.type} must be addressed to ${role}, addressed to ${JSON.stringify(roles)}`
            );
            const seen = role === first ? items : await digest(row, role);
            const seenHit = find(row, seen);
            j.expect(
              seenHit !== undefined,
              `${row.type} about ${row.subjectRef} is missing from the ${role} digest`
            );
            // The digest is shaped per role: every call must be in that role's tool preset.
            const preset = (PRESET_TOOLS as Record<string, readonly string[] | undefined>)[role];
            if (preset && seenHit) {
              for (const call of parseNextActions(seenHit.next, `${row.type} next (${role})`)) {
                j.expect(
                  preset.includes(call.tool),
                  `${row.type}: ${call.tool}.${String(call.args.action)} is outside the ${role} preset`
                );
              }
            }
          }
          for (const role of row.notRoles) {
            j.expect(
              !roles.includes(role),
              `${row.type} must not be addressed to ${role}, addressed to ${JSON.stringify(roles)}`
            );
            j.expect(
              find(row, await digest(row, role)) === undefined,
              `${row.type} about ${row.subjectRef} leaked into the ${role} digest`
            );
          }

          // Evidence at or beyond the threshold.
          const evidence = arr(hit.evidence, "evidence").map((e) => rec(e, "evidence"));
          for (const rule of row.evidence) {
            const found = evidence.find((e) => e.metric === rule.metric);
            j.expect(
              found !== undefined,
              `${row.type}: no ${rule.metric} evidence, has ${JSON.stringify(evidence.map((e) => e.metric))}`
            );
            if (!found) continue;
            if ("exact" in rule) {
              if ("value" in rule.exact) {
                j.equal(found.value, rule.exact.value, `${row.type}: value of ${rule.metric}`);
              }
              if ("threshold" in rule.exact) {
                j.equal(
                  found.threshold,
                  rule.exact.threshold,
                  `${row.type}: threshold of ${rule.metric}`
                );
              }
              continue;
            }
            const value = found.value;
            j.expect(
              typeof value === "number",
              `${row.type}: ${rule.metric} is ${JSON.stringify(value)}, not a number`
            );
            if (typeof value !== "number") continue;
            if ("thresholdEquals" in rule) {
              j.equal(
                found.threshold,
                rule.thresholdEquals,
                `${row.type}: threshold of ${rule.metric}`
              );
            } else if ("atThreshold" in rule) {
              j.expect(
                typeof found.threshold === "number" && value >= found.threshold,
                `${row.type}: ${rule.metric} ${value} is below its threshold ${JSON.stringify(found.threshold)}`
              );
            } else {
              j.expect(
                value >= rule.atLeast,
                `${row.type}: ${rule.metric} is ${value}, expected at least ${rule.atLeast} (${row.where})`
              );
            }
          }
          if (row.forecastAfter !== undefined) {
            const forecast = rec(hit.forecast, `${row.type} forecast`);
            j.expect(
              typeof forecast.breachAt === "string" &&
                Date.parse(forecast.breachAt) > Date.parse(row.forecastAfter),
              `${row.type}: forecast.breachAt ${JSON.stringify(forecast.breachAt)} must lie after ${row.forecastAfter}`
            );
          }
          if (row.related) {
            const related = arr(hit.relatedSubjects, "relatedSubjects").map(
              (s) => rec(s, "related").ref
            );
            for (const ref of row.related) {
              j.expect(
                related.includes(ref),
                `${row.type} must name ${ref} among its related subjects, names ${JSON.stringify(related)}`
              );
            }
          }

          // The first calls go to the tool that fixes it, with the args that name the subject.
          const next: NextAction[] = parseNextActions(hit.next, `${row.type} next`);
          for (const [i, expected] of row.next.entries()) {
            const call = next[i];
            j.expect(call !== undefined, `${row.type}: no call #${i + 1} in next`);
            if (!call) continue;
            j.equal(call.tool, expected.tool, `${row.type}: tool of call #${i + 1}`);
            j.expect(
              Object.entries(expected.args).every(([key, value]) =>
                value === ANY_AGENT
                  ? typeof call.args[key] === "string" && /^agent-/.test(call.args[key])
                  : JSON.stringify(call.args[key]) === JSON.stringify(value)
              ),
              `${row.type}: call #${i + 1} must carry ${JSON.stringify(expected.args)}, carries ${JSON.stringify(call.args)}`
            );
          }
          const lead = next[0];
          if (lead) {
            await checkNextActions(ctx, [lead], `${row.type} first call`, {
              execute: row.noExecuteLead !== true,
            });
          }

          if (row.clear) {
            await row.clear(next);
            await pollUntil(
              `${row.type} gone from the ${first} digest once its condition is removed`,
              () => digest(row, first),
              (found) => find(row, found) === undefined,
              { timeoutMs: 45_000, everyMs: 3_000 }
            );
          }
        });
        ranTypes.add(row.type);
      }

      if (!cycle) {
        j.skip(
          "Insight: dependency_cycle",
          `GitHub refused the closing blocked-by edge, so no cycle can exist on this repo: ${"refused" in extras.cycle ? extras.cycle.refused : ""}`
        );
      }
      for (const skipped of skippedTypes()) {
        j.skip(`Insight: ${skipped.type}`, skipped.reason);
      }
      await j.step(
        "Insight: every type the product defines has a row here, in the preventive journey, or a stated reason",
        () => {
          // A refused cycle is reported as a skip above, with GitHub's reason.
          const ran = cycle ? ranTypes : new Set([...ranTypes, "dependency_cycle"]);
          const problems = coverageProblems(ran);
          j.expect(problems.length === 0, `coverage gaps: ${problems.join("; ")}`);
        }
      );
    } finally {
      if (thresholdsChanged) {
        await send(ctx, "system", {
          action: "update_policy",
          insights: { thresholds: originalThresholds },
        }).catch(() => undefined);
      }
      if (staleLimitChanged) {
        await send(ctx, "system", {
          action: "update_policy",
          stale: { perRole: { engineer: originalEngineerLimit } },
        }).catch(() => undefined);
      }
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
