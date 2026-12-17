import {
  INVENTED_ITEM,
  INVENTED_LABEL,
  INVENTED_RELATED,
  INVENTED_ROADMAP_MILESTONE,
} from "../fake-llm/kinds";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, tagged } from "../runtime/util";
import { need } from "../state";
import {
  act,
  arr,
  checkNextActions,
  dataOf,
  ensureLabel,
  int,
  listAll,
  listPage,
  rec,
  str,
} from "./support";
import {
  aiAct,
  aiRead,
  createTextIssue,
  expectModelAnswered,
  fakeStats,
  isFakeMode,
  issueLabels,
  metaOf,
  repoLabelNames,
  skipWithoutAi,
} from "./support-ai";

const JOURNEY = "ai-coverage";
const DOMAIN = `journey:${JOURNEY}`;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PRD_FEATURES = [
  {
    id: "feature-1",
    title: "Refund status email",
    priority: "high",
    complexity: 3,
    text: "Send an email when the refund is created and when it settles.",
  },
  {
    id: "feature-2",
    title: "In-app refund tracker",
    priority: "medium",
    complexity: 4,
    text: "Show the state of every refund in the customer's order history.",
  },
] as const;

/** A PRD in the form the planner reads. Objectives and metrics are bullets, so the matrix extracts exactly four requirements. */
function prdText(ctx: SeedContext): string {
  return [
    `# ${tagged(ctx, "Refund Notifications")}`,
    "",
    "## Overview",
    "Tell customers when a refund is on its way and when it has landed, by email and in the app.",
    "",
    "## Objectives",
    "- Customers learn about every refund without contacting support",
    "- Support can see the same refund state the customer sees",
    "",
    "## Features",
    ...PRD_FEATURES.flatMap((f) => [
      `### ${f.title} (${f.priority}, complexity: ${f.complexity})`,
      f.text,
    ]),
    "",
    "## Metrics",
    "- Refund status tickets drop by half",
    "- Every refund shows a state within a minute",
  ].join("\n");
}

const SIMPLE_TASK = {
  taskTitle: "Rename the export button label",
  taskDescription: "Change the text of the export button from Download to Export CSV on the page.",
};
const COMPLEX_TASK = {
  taskTitle: "Idempotent refund ledger migration",
  taskDescription:
    "Migrate the refund ledger to the new settlement schema with idempotent writes, an audit trail " +
    "and PCI scoped encryption, reconciled against the payments provider.",
};

const ROADMAP_REQUIREMENTS = [
  "Customers see the state of every refund",
  "Finance can export the refund ledger",
  "Support can reissue a failed refund",
  "Fraud checks run before a refund is paid",
];

const ROUGH_ISSUE = {
  title: "Refund API returns 500 on retry",
  description:
    "Calling POST /refunds twice with the same idempotency key fails with a server error. " +
    "The log shows a NullPointerException in RefundService.process after the first refund settled. " +
    "Support sees customers charged twice and has no way to tell which call succeeded.",
};

const BUG = {
  title: "Ledger export job crashes on months without refunds",
  body:
    "The monthly ledger export throws an exception and stops with a stack trace " +
    "when the month has no refunds at all.",
};
const FEATURE = {
  title: "Add a refund approval step for large amounts",
  body: "Support leads would like to approve every refund above a threshold before it is paid.",
};

/** What the issue stack of `find_related` says about each other: see the step. */
const RELATED_BASE =
  "Customers whose refund settled never receive the status email. The email worker logs no error " +
  "and the refund stays silent after settlement.";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Number of the newest issue of the repository (0 when there is none): the journey runs alone, so a write shows here. */
async function newestIssueNumber(ctx: SeedContext): Promise<number> {
  const { data } = await ctx.client.call("manage_issues", {
    action: "list",
    status: "all",
    sort: "created",
    direction: "desc",
    limit: 1,
  });
  const first = listPage(data, "newest issue").items[0];
  return first === undefined ? 0 : int(first.number, "newest issue number");
}

async function commentCount(ctx: SeedContext, issueNumber: number): Promise<number> {
  return (await listAll(ctx, "manage_issues", { action: "list_comments", issueNumber, limit: 100 }))
    .items.length;
}

const numberOf = (value: unknown, what: string): number => {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`expected ${what} to be a number, got ${JSON.stringify(value)}`);
  }
  return value;
};

/** `op|target` of every change of a change set: what a preview proposed or an apply wrote. */
const changeKeys = (changes: unknown, field: "proposed" | "applied", what: string): string[] =>
  arr(rec(changes, what)[field], `${what}.${field}`)
    .map((c, n) => {
      const change = rec(c, `${what}.${field}[${n}]`);
      return `${str(change.op, "op")}|${str(change.target, "target")}`;
    })
    .sort();

interface ScratchIssue {
  number: number;
  nodeId: string;
  title: string;
  itemId: string;
}

interface SprintItem {
  id: string;
  title: string;
  description: string;
  points: number;
  priority: string;
}

/** The issues `find_related` is asked about: number and node id of each. */
interface RelatedFixture {
  source: number;
  similar: number;
  component: number;
  blocker: number;
  unrelated: number;
  ids: Record<"source" | "similar" | "component" | "blocker" | "unrelated", string>;
}

/**
 * PM works the AI's remaining actions: planning a feature, scoring and splitting a task, tracing a PRD to its
 * tasks, enriching and relating issues, triaging a whole project, assessing a sprint's risk and planning a
 * roadmap. A preview writes nothing; what is applied is what was previewed; what the model makes up never
 * reaches GitHub. The journey runs alone: its "nothing was created" checks read the repository's newest issue.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project"],
  tiers: ["full"],
  serial: true,
  estimatePoints: 140,
  async run(ctx: SeedContext, j: JourneyRunner) {
    if (skipWithoutAi(j, "AI feature planning, enrichment, triage and roadmap need a model"))
      return;
    const exact = isFakeMode();
    const runTag = need(ctx.shared, "labels.runTag");
    const stats0 = exact ? await fakeStats() : undefined;

    // ---- ai_generate -------------------------------------------------------------------------

    await j.step(
      "Decision: add_feature analyses and plans a feature in memory, and creates no issue",
      async () => {
        const idea = tagged(ctx, "Refund history CSV export");
        const newest = await newestIssueNumber(ctx);
        const result = await aiRead(ctx, "ai_generate", {
          action: "add_feature",
          featureIdea: idea,
          description:
            "Finance operators download the refund history of a month as a CSV file to reconcile it.",
          requestedBy: "seed-pm",
        });
        expectModelAnswered(j, result, "add_feature");
        const request = rec(result.featureRequest, "featureRequest");
        j.equal(request.featureIdea, idea, "the request names the feature that was asked for");
        j.equal(request.requestedBy, "seed-pm", "the request records who asked");
        j.equal(result.issuesCreated, 0, "the feature is planned in memory: no issue is created");
        const planned = numberOf(result.tasksPlanned, "tasksPlanned");
        j.expect(planned >= 1, `a feature is expanded into at least one task, got ${planned}`);
        j.expect(
          numberOf(result.estimatedEffort, "estimatedEffort") > 0,
          "the planned tasks carry an effort estimate"
        );
        if (exact) {
          j.equal(planned, 3, "the model planned design, implementation and release");
          j.expect(
            /Recommendation:\*\* approve/.test(str(result.summary, "summary")),
            "the summary carries the model's recommendation"
          );
        }
        j.equal(await newestIssueNumber(ctx), newest, "no issue was created by planning");
      }
    );

    await j.step(
      "Decision: analyze_complexity scores a task by what it touches, not by its length",
      async () => {
        const score = async (task: { taskTitle: string; taskDescription: string }) => {
          const result = await aiRead(ctx, "ai_generate", {
            action: "analyze_complexity",
            ...task,
          });
          expectModelAnswered(j, result, `analyze_complexity ${task.taskTitle}`);
          const analysis = rec(result.analysis, "analysis");
          const complexity = numberOf(analysis.newComplexity, "newComplexity");
          const hours = numberOf(analysis.estimatedHours, "estimatedHours");
          j.expect(
            complexity >= 1 && complexity <= 10,
            `complexity is on the 1-10 scale: ${complexity}`
          );
          j.expect(hours > 0, `the estimate is positive: ${hours}h`);
          j.expect(
            !(complexity === 5 && hours === 20),
            "the answer is the model's, not the fallback of an unavailable one"
          );
          j.equal(
            numberOf(rec(analysis.breakdown, "breakdown").total, "breakdown total"),
            hours,
            "the effort breakdown adds up to the estimate"
          );
          return { complexity, hours, analysis };
        };
        const simple = await score(SIMPLE_TASK);
        const complex = await score(COMPLEX_TASK);
        j.expect(
          complex.complexity > simple.complexity,
          `a payments ledger migration is more complex (${complex.complexity}) than a label rename (${simple.complexity})`
        );
        j.expect(
          complex.hours > simple.hours,
          `and takes longer (${complex.hours}h vs ${simple.hours}h)`
        );
        if (exact) {
          j.equal(simple.complexity, 2, "a rename touches nothing");
          j.equal(complex.complexity, 10, "the migration touches every concern");
          j.expect(
            arr(complex.analysis.risks, "risks").length >= 1,
            "a very complex task is reported with risks"
          );
        }
      }
    );

    await j.step(
      "Decision: expand_task splits a complex task into smaller subtasks and creates no issue",
      async () => {
        const newest = await newestIssueNumber(ctx);
        const targetComplexity = 3;
        const result = await aiRead(ctx, "ai_generate", {
          action: "expand_task",
          ...COMPLEX_TASK,
          currentComplexity: 8,
          maxDepth: 1,
          targetComplexity,
        });
        expectModelAnswered(j, result, "expand_task");
        const subtasks = arr(result.subtasks, "subtasks").map((s, n) => rec(s, `subtask ${n}`));
        j.expect(
          subtasks.length >= 2,
          `a complex task is split into several subtasks, got ${subtasks.length}`
        );
        const ids = subtasks.map((s) => str(s.id, "subtask id"));
        j.equal(new Set(ids).size, ids.length, "subtask ids are unique");
        for (const s of subtasks) {
          const label = `subtask "${str(s.title, "subtask title")}"`;
          j.expect(
            numberOf(s.complexity, `${label} complexity`) <= targetComplexity,
            `${label} is no bigger than the target complexity ${targetComplexity}`
          );
          j.expect(
            numberOf(s.estimatedHours, `${label} hours`) > 0,
            `${label} carries an estimate`
          );
          j.expect(
            arr(s.acceptanceCriteria, `${label} acceptance criteria`).length >= 1,
            `${label} says how to know it is done`
          );
          j.expect(
            !/ - (Setup|Implementation|Testing)$/.test(String(s.title)),
            `${label} was written by the model, not by the unavailable-model fallback`
          );
        }
        const metrics = rec(result.metrics, "metrics");
        j.equal(metrics.totalSubtasks, subtasks.length, "the metrics count the subtasks");
        j.equal(
          metrics.totalEffort,
          subtasks.reduce((sum, s) => sum + numberOf(s.estimatedHours, "hours"), 0),
          "the metrics add up the subtasks' effort"
        );
        const known = new Set(ids);
        for (const [n, d] of arr(result.dependencies, "dependencies").entries()) {
          const edge = rec(d, `dependency ${n}`);
          j.expect(
            known.has(String(edge.from)) && known.has(String(edge.to)),
            `dependency ${n} joins two subtasks of the split`
          );
        }
        if (exact) {
          j.equal(subtasks.length, 4, "design, implementation, test, release");
          j.expect(
            subtasks.every((s) => String(s.title).includes(COMPLEX_TASK.taskTitle)),
            "every subtask is about the task that was split"
          );
        }
        // Splitting is a plan: sub-issues exist only after materialize_tasks.
        j.equal(await newestIssueNumber(ctx), newest, "no issue was created by the split");
      }
    );

    await j.step(
      "Decision: the traceability matrix links the PRD's requirements to features, use cases and tasks",
      async () => {
        const content = prdText(ctx);
        const planned = await aiRead(ctx, "ai_generate", {
          action: "generate_tasks",
          prdContent: content,
          maxTasks: 8,
        });
        expectModelAnswered(j, planned, "generate_tasks");
        const plan = arr(planned.tasks, "plan tasks").map((t, n) => rec(t, `task ${n}`));
        j.expect(plan.length >= 3, `the PRD is planned as several tasks, got ${plan.length}`);

        const tier = (p: unknown) =>
          ["critical", "high", "medium", "low"].includes(String(p)) ? String(p) : "medium";
        const tasks = plan.map((t) => ({
          id: str(t.id, "task id"),
          title: str(t.title, "task title"),
          description: str(t.description, "task description"),
          complexity: Math.min(10, Math.max(1, numberOf(t.complexity, "task complexity"))),
          estimatedHours: numberOf(t.estimatedHours, "task hours"),
          priority: tier(t.priority),
        }));
        const features = PRD_FEATURES.map((f) => ({
          id: f.id,
          title: f.title,
          description: f.text,
          priority: f.priority,
          userStories: [
            `As a customer, I want ${f.title.toLowerCase()} so that I always know where my refund is`,
          ],
          acceptanceCriteria: [`${f.title} works end to end`],
          estimatedComplexity: f.complexity,
        }));

        const result = await aiRead(ctx, "ai_generate", {
          action: "create_traceability_matrix",
          projectId: need(ctx.shared, "project.id"),
          prdContent: content,
          features,
          tasks,
        });
        const spent = metaOf(result, "create_traceability_matrix");
        j.expect(
          !spent.degraded && spent.inputTokens === 0 && spent.outputTokens === 0,
          "a matrix is pure computation: no model, no tokens"
        );
        const matrix = rec(result.traceabilityMatrix, "traceabilityMatrix");
        const requirements = arr(matrix.businessRequirements, "businessRequirements").map((r, n) =>
          rec(r, `requirement ${n}`)
        );
        const useCases = arr(matrix.useCases, "useCases").map((u, n) => rec(u, `use case ${n}`));
        const enhanced = arr(matrix.tasks, "matrix tasks").map((t, n) =>
          rec(t, `matrix task ${n}`)
        );
        const links = arr(matrix.traceabilityLinks, "traceabilityLinks").map((l, n) =>
          rec(l, `link ${n}`)
        );

        j.equal(
          requirements.length,
          4,
          "the PRD's two objectives and two metrics are the requirements"
        );
        j.equal(result.totalFeatures, features.length, "every feature of the PRD is in the matrix");
        j.equal(result.totalTasks, tasks.length, "every task of the plan is in the matrix");
        j.equal(useCases.length, features.length, "each feature's user story is one use case");

        const featureIds = new Set<string>(features.map((f) => f.id));
        const requirementIds = new Set(requirements.map((r) => str(r.id, "requirement id")));
        const useCaseIds = new Set(useCases.map((u) => str(u.id, "use case id")));
        const taskIds = new Set(tasks.map((t) => t.id));
        const known = new Set([...featureIds, ...requirementIds, ...useCaseIds, ...taskIds]);
        const edges = links.map((l) => ({
          from: str(l.fromRequirementId, "link from"),
          to: str(l.toRequirementId, "link to"),
        }));
        for (const e of edges) {
          j.expect(
            known.has(e.from) && known.has(e.to),
            `link ${e.from} -> ${e.to} joins known items`
          );
        }
        const linked = (from: string, to: string) =>
          edges.some((e) => e.from === from && e.to === to);

        for (const feature of features) {
          const mine = useCases.filter((u) => u.parentFeatureId === feature.id);
          j.expect(mine.length >= 1, `feature "${feature.title}" has a use case`);
          for (const u of mine) {
            j.expect(
              linked(feature.id, str(u.id, "use case id")),
              `feature "${feature.title}" is linked to its use case`
            );
          }
        }
        j.expect(
          edges.some((e) => requirementIds.has(e.from) && featureIds.has(e.to)),
          "a business requirement of the PRD is linked to a feature that derives from it"
        );

        const orphans = enhanced
          .filter(
            (t) =>
              arr(t.implementsRequirements ?? [], "implementsRequirements").length === 0 &&
              arr(t.implementsUseCases ?? [], "implementsUseCases").length === 0 &&
              arr(t.implementsFeatures ?? [], "implementsFeatures").length === 0
          )
          .map((t) => str(t.id, "task id"))
          .sort();
        const coverage = rec(matrix.coverage, "coverage");
        j.equal(
          arr(coverage.orphanedTasks, "orphanedTasks").map(String).sort(),
          orphans,
          "the coverage names exactly the tasks that trace to nothing"
        );
        j.equal(
          coverage.featuresCovered,
          features.length,
          "every feature is covered by a use case"
        );
        const validation = rec(result.validation, "validation");
        const score = numberOf(validation.score, "validation score");
        j.expect(score >= 0 && score <= 100, `the completeness score is 0-100: ${score}`);

        if (exact) {
          // PRD -> feature -> use case -> task, end to end.
          for (const feature of features) {
            const useCase = useCases.find((u) => u.parentFeatureId === feature.id);
            const implementing = tasks.find((t) => t.title === `Implement ${feature.title}`);
            j.expect(
              useCase !== undefined && implementing !== undefined,
              `feature "${feature.title}" has a use case and an implementing task in the plan`
            );
            j.expect(
              linked(str(useCase?.id, "use case id"), implementing?.id ?? ""),
              `the use case of "${feature.title}" is implemented by the task "Implement ${feature.title}"`
            );
          }
          j.equal(
            orphans.length,
            0,
            "every task of the plan traces to a requirement, feature or use case"
          );
        }
      }
    );

    // ---- ai_analyze: sections, relations ------------------------------------------------------

    await j.step(
      "Decision: enrich_issue_sections turns a rough report into sections, keeps the original and writes nothing",
      async () => {
        const catalogue = ["bug", "documentation", "enhancement"];
        const newest = await newestIssueNumber(ctx);
        const result = await aiRead(ctx, "ai_analyze", {
          action: "enrich_issue_sections",
          issueTitle: ROUGH_ISSUE.title,
          issueDescription: ROUGH_ISSUE.description,
          repositoryLabels: catalogue,
        });
        expectModelAnswered(j, result, "enrich_issue_sections");
        const original = rec(result.original, "original");
        j.equal(original.title, ROUGH_ISSUE.title, "the original title is kept");
        j.equal(
          original.body,
          ROUGH_ISSUE.description,
          "the original description is kept verbatim"
        );
        j.equal(
          result.preserveOriginal,
          true,
          "a substantial description is preserved, not rewritten"
        );
        j.expect(
          str(result.enrichedBody, "enrichedBody").includes(ROUGH_ISSUE.description.slice(0, 40)),
          "the enriched body still contains the original text"
        );
        const sections = rec(result.sections, "sections");
        for (const name of ["problem", "acceptanceCriteria"]) {
          const section = rec(sections[name], `section ${name}`);
          j.expect(
            str(section.content, `${name} content`).length > 0,
            `the ${name} section has content`
          );
          const confidence = numberOf(section.confidence, `${name} confidence`);
          j.expect(
            Number.isInteger(confidence) && confidence >= 0 && confidence <= 100,
            `${name} confidence is a 0-100 percentage: ${confidence}`
          );
        }
        for (const label of arr(result.suggestedLabels, "suggestedLabels").map(String)) {
          j.expect(
            catalogue.includes(label),
            `suggested label "${label}" is one the caller offered`
          );
        }
        if (exact) {
          j.expect(
            String(rec(sections.problem, "problem").content).includes("idempotency key"),
            "the problem section is written from the report's own words"
          );
          j.equal(
            arr(result.suggestedLabels, "suggestedLabels").map(String),
            ["bug"],
            "a server error with a stack trace is a bug"
          );
        }
        const brief = await aiRead(ctx, "ai_analyze", {
          action: "enrich_issue_sections",
          issueTitle: "Refund emails are late",
          issueDescription: "They arrive after a day.",
          repositoryLabels: catalogue,
        });
        j.equal(brief.preserveOriginal, false, "a brief description is integrated into a rewrite");
        j.equal(await newestIssueNumber(ctx), newest, "enrichment of sections creates no issue");
      }
    );

    const related: RelatedFixture = {
      source: 0,
      similar: 0,
      component: 0,
      blocker: 0,
      unrelated: 0,
      ids: { source: "", similar: "", component: "", blocker: "", unrelated: "" },
    };
    let issuesReady = false;
    await j.step(
      "Setup: a source issue, a near-identical report, a component sibling, a blocker and an unrelated issue",
      async () => {
        const blocker = await createTextIssue(
          ctx,
          JOURNEY,
          "blocker",
          "Refund ledger schema migration",
          "Migrate the ledger tables before the refund exports run."
        );
        const source = await createTextIssue(
          ctx,
          JOURNEY,
          "source",
          "Refund status emails are not sent after settlement",
          `${RELATED_BASE} This is blocked by #${blocker.number}.`
        );
        const similar = await createTextIssue(
          ctx,
          JOURNEY,
          "similar",
          "Refund status emails are not sent after settlement",
          `${RELATED_BASE} Seen on the card refunds page.`
        );
        const component = await createTextIssue(
          ctx,
          JOURNEY,
          "component",
          "Refund dashboard widget",
          "The operations dashboard shows a widget with the refunds of the day."
        );
        const unrelated = await createTextIssue(
          ctx,
          JOURNEY,
          "unrelated",
          "Rotate the webhook signing keys",
          "The signing keys of the webhook endpoint expire this quarter."
        );
        related.source = source.number;
        related.similar = similar.number;
        related.component = component.number;
        related.blocker = blocker.number;
        related.unrelated = unrelated.number;
        related.ids = {
          source: source.nodeId,
          similar: similar.nodeId,
          component: component.nodeId,
          blocker: blocker.nodeId,
          unrelated: unrelated.nodeId,
        };
        issuesReady = true;
      }
    );

    if (issuesReady) {
      await j.step(
        "Decision: find_related finds a near-identical report, an explicit blocker and a component sibling, and nothing else",
        async () => {
          const candidates = [
            {
              key: "similar",
              title: "Refund status emails are not sent after settlement",
              body: `${RELATED_BASE} Seen on the card refunds page.`,
              labels: ["bug"],
            },
            {
              key: "component",
              title: "Refund dashboard widget",
              body: "The operations dashboard shows a widget with the refunds of the day.",
              labels: ["component:refunds", "bug"],
            },
            {
              key: "blocker",
              title: "Refund ledger schema migration",
              body: "Migrate the ledger tables before the refund exports run.",
              labels: [],
            },
            {
              key: "unrelated",
              title: "Rotate the webhook signing keys",
              body: "The signing keys of the webhook endpoint expire this quarter.",
              labels: [],
            },
          ] as const;
          const repositoryIssues = [
            {
              id: related.ids.source as string,
              number: related.source,
              title: "Refund status emails are not sent after settlement",
              body: `${RELATED_BASE} This is blocked by #${related.blocker}.`,
              labels: ["component:refunds"],
              state: "open",
            },
            ...candidates.map((c) => ({
              id: related.ids[c.key] as string,
              number: related[c.key],
              title: c.title,
              body: c.body,
              labels: [...c.labels],
              state: "open",
            })),
          ];
          const args = {
            action: "find_related",
            issueId: related.ids.source,
            issueTitle: "Refund status emails are not sent after settlement",
            issueDescription: `${RELATED_BASE} This is blocked by #${related.blocker}.`,
            issueLabels: ["component:refunds"],
          };
          const result = await aiRead(ctx, "ai_analyze", { ...args, repositoryIssues });
          expectModelAnswered(j, result, "find_related");
          const relationships = arr(result.relationships, "relationships").map((r, n) =>
            rec(r, `relationship ${n}`)
          );
          const byTarget = new Map(relationships.map((r) => [str(r.targetIssueId, "target"), r]));
          const confidences = relationships.map((r) => numberOf(r.confidence, "confidence"));
          j.expect(
            confidences.every(
              (c, n) => c >= 0 && c <= 1 && (n === 0 || (confidences[n - 1] ?? 0) >= c)
            ),
            `confidences are 0-1 and the list is strongest first: ${confidences.join(", ")}`
          );
          j.expect(
            !byTarget.has(related.ids.source as string),
            "an issue is never related to itself"
          );
          j.expect(!byTarget.has(INVENTED_RELATED), "an issue the model made up is not reported");
          const candidateIds = new Set(candidates.map((c) => related.ids[c.key]));
          for (const id of byTarget.keys()) {
            j.expect(candidateIds.has(id), `relationship target ${id} is one of the candidates`);
          }
          const blocker = byTarget.get(related.ids.blocker as string);
          j.equal(
            blocker?.relationshipType,
            "dependency",
            "an explicit '#N' reference is a dependency"
          );
          j.equal(blocker?.subType, "blocked_by", "'blocked by' says which way it points");
          j.equal(
            byTarget.get(related.ids.component as string)?.relationshipType,
            "component",
            "a shared component label groups the issues"
          );
          j.expect(
            byTarget.has(related.ids.similar as string),
            "a near-identical report is related to the issue"
          );
          if (exact) {
            j.equal(
              byTarget.get(related.ids.similar as string)?.relationshipType,
              "semantic",
              "near-identical wording is a semantic relation"
            );
          }
          j.expect(
            !byTarget.has(related.ids.unrelated as string),
            "an unrelated issue is not related"
          );

          // Without a candidate list the repository's own recent issues are searched.
          const grounded = await aiRead(ctx, "ai_analyze", args);
          const found = new Set(
            arr(grounded.relationships, "grounded relationships").map((r) =>
              str(rec(r, "relationship").targetIssueId, "target")
            )
          );
          j.expect(
            found.has(related.ids.similar as string) && found.has(related.ids.blocker as string),
            "searching the repository's recent issues finds the same report and blocker"
          );
          j.expect(
            !found.has(related.ids.source as string),
            "the repository search skips the issue itself"
          );
          j.expect(
            arr(metaOf(grounded, "find_related (repository)").groundedOn, "groundedOn").some(
              (g) => rec(g, "grounding").source === "issues"
            ),
            "the answer says it was grounded on the repository's issues"
          );
        }
      );
    }

    // ---- scratch project: triage_all and plan_project_roadmap ---------------------------------

    let scratch: { projectId: string; issues: ScratchIssue[] } | undefined;
    await j.step("Setup: a scratch project holding exactly two seed issues", async () => {
      const title = tagged(ctx, "Seed AI scratch");
      ctx.manifest.intend({ domain: DOMAIN, kind: "project", tag: title });
      const created = dataOf(
        await act(ctx, "manage_project", { action: "create", title }),
        "create"
      );
      const projectId = str(created.id, "project id");
      ctx.manifest.record({
        domain: DOMAIN,
        kind: "project",
        id: projectId,
        tag: title,
        cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
      });
      if (!(await repoLabelNames(ctx)).some((l) => /bug/i.test(l))) {
        await ensureLabel(ctx, "bug", "Something is broken");
      }
      const issues: ScratchIssue[] = [];
      for (const [key, text] of [
        ["bug", BUG],
        ["feature", FEATURE],
      ] as const) {
        const issue = await createTextIssue(ctx, JOURNEY, `scratch-${key}`, text.title, text.body);
        const added = dataOf(
          await act(ctx, "manage_project", {
            action: "add_item",
            projectId,
            contentId: issue.nodeId,
            contentType: "issue",
          }),
          `add ${key}`
        );
        issues.push({ ...issue, itemId: str(added.id, "item id") });
      }
      await pollUntil(
        "the scratch project lists both seed issues",
        async () =>
          (await listAll(ctx, "manage_project", { action: "list_items", projectId, limit: 100 }))
            .items,
        (items) => items.length >= issues.length,
        { initialDelayMs: 3_000 }
      );
      scratch = { projectId, issues };
    });

    if (scratch) {
      const { projectId, issues } = scratch;
      const seedIds = new Set(issues.map((i) => i.nodeId));

      await j.step(
        "Decision: triage_all previews the project's issues, then writes exactly that, on seed issues only",
        async () => {
          const repoLabels = await repoLabelNames(ctx);
          const args = { action: "triage_all", projectId, onlyUntriaged: true };
          const before = new Map<number, { labels: string[]; comments: number }>();
          for (const i of issues) {
            before.set(i.number, {
              labels: await issueLabels(ctx, i.number),
              comments: await commentCount(ctx, i.number),
            });
          }

          const preview = await aiAct(ctx, "ai_analyze", args);
          const p = dataOf(preview, "triage_all preview");
          j.equal(p.mode, "preview", "triage_all previews by default");
          expectModelAnswered(j, p, "triage_all");
          const previewed = arr(p.results, "results").map((r, n) => rec(r, `result ${n}`));
          j.equal(p.triaged, issues.length, "both issues of the project were triaged");
          for (const r of previewed) {
            j.expect(
              seedIds.has(str(r.issueId, "result issue id")),
              `triage_all only touched seed issues, found "${String(r.issueTitle)}"`
            );
            const changes = rec(r.changes, "changes");
            j.equal(changes.mode, "preview", "each result is a preview");
            j.equal(arr(changes.applied, "applied").length, 0, "a preview applies nothing");
            j.expect(
              arr(changes.proposed, "proposed").length >= 1,
              `"${String(r.issueTitle)}" has a proposed write`
            );
            for (const a of arr(r.actions, "actions").map((x) => rec(x, "action"))) {
              if (a.type === "label") {
                j.expect(
                  repoLabels.includes(String(a.value)),
                  `a label action only names repository labels, found "${String(a.value)}"`
                );
              }
            }
          }
          if (exact) {
            const category = (issue: ScratchIssue) =>
              rec(
                rec(
                  previewed.find((r) => r.issueId === issue.nodeId),
                  "result"
                ).classification,
                "classification"
              ).category;
            j.equal(
              category(issues[0] as ScratchIssue),
              "bug",
              "a crash with a stack trace is a bug"
            );
            j.equal(
              category(issues[1] as ScratchIssue),
              "feature",
              "a request for new behaviour is a feature"
            );
            for (const r of previewed) {
              j.expect(
                arr(r.discardedActions, "discardedActions").some(
                  (d) => rec(d, "discarded").value === INVENTED_LABEL
                ),
                "the label the model invented is discarded"
              );
            }
          }
          for (const i of issues) {
            const was = before.get(i.number);
            j.equal(
              await issueLabels(ctx, i.number),
              was?.labels,
              `the preview left #${i.number}'s labels alone`
            );
            j.equal(
              await commentCount(ctx, i.number),
              was?.comments,
              `the preview wrote no comment on #${i.number}`
            );
          }
          j.expect(
            preview.nextActions.some((n) => n.args.apply === true),
            "the preview offers the call that writes it"
          );
          await checkNextActions(ctx, preview.nextActions, "triage_all preview", {
            execute: false,
          });

          const appliedOutcome = await aiAct(ctx, "ai_analyze", { ...args, apply: true });
          const applied = dataOf(appliedOutcome, "triage_all apply");
          j.equal(applied.mode, "applied", "apply writes");
          // Batch failures ride the ActionOutcome envelope, not its data.
          j.equal(appliedOutcome.failures.length, 0, "no issue failed to triage");
          const written = arr(applied.results, "applied results").map((r, n) =>
            rec(r, `applied ${n}`)
          );
          j.equal(written.length, previewed.length, "the same issues were triaged");
          for (const r of written) {
            const issueId = str(r.issueId, "applied issue id");
            j.expect(seedIds.has(issueId), "the write touched a seed issue");
            const changes = rec(r.changes, "changes");
            j.equal(changes.mode, "applied", "each result is applied");
            j.equal(arr(changes.failures, "failures").length, 0, "no write failed");
            if (exact) {
              j.equal(
                changeKeys(changes, "applied", "applied changes"),
                changeKeys(
                  rec(
                    previewed.find((x) => x.issueId === issueId),
                    "previewed"
                  ).changes,
                  "proposed",
                  "previewed changes"
                ),
                "what was written is what was previewed"
              );
            }
          }
          for (const i of issues) {
            const labels = await issueLabels(ctx, i.number);
            j.expect(labels.includes("triaged"), `#${i.number} carries the triaged marker`);
            for (const l of labels) {
              j.expect(
                repoLabels.includes(l) || l === "triaged" || l === runTag || l.startsWith("seed:"),
                `triage wrote only labels the repository has, found "${l}" on #${i.number}`
              );
            }
            j.equal(
              await commentCount(ctx, i.number),
              (before.get(i.number)?.comments ?? 0) + 1,
              `#${i.number} got exactly one audit comment`
            );
          }
          const again = dataOf(await aiAct(ctx, "ai_analyze", args), "triage_all again");
          j.equal(again.triaged, 0, "once triaged, an issue is skipped by onlyUntriaged");
        }
      );

      await j.step(
        "Decision: plan_project_roadmap previews milestones for the project's issues and creates nothing",
        async () => {
          const milestoneTitles = async () =>
            new Set(
              (
                await listAll(ctx, "manage_milestones", {
                  action: "list",
                  status: "all",
                  limit: 100,
                })
              ).items.map((m) => str(m.title, "milestone title"))
            );
          const before = await milestoneTitles();
          const preview = await aiAct(ctx, "ai_plan", {
            action: "plan_project_roadmap",
            projectId,
            targetMilestones: 2,
          });
          const data = dataOf(preview, "plan_project_roadmap");
          expectModelAnswered(j, data, "plan_project_roadmap");
          j.equal(data.mode, "preview", "a roadmap plan is a preview unless applied");
          j.equal(data.createdMilestones, 0, "no milestone was created");
          j.equal(data.updatedIssues, 0, "no issue was assigned");
          const changes = rec(data.changes, "changes");
          j.equal(arr(changes.applied, "applied").length, 0, "nothing was written");
          const plan = rec(data.plan, "plan");
          const milestones = arr(plan.milestones, "plan milestones").map((m, n) =>
            rec(m, `milestone ${n}`)
          );
          j.expect(milestones.length >= 1, "the project's issues are planned into milestones");
          const proposed = arr(changes.proposed, "proposed").map((c, n) => rec(c, `proposed ${n}`));
          j.equal(
            proposed.filter((c) => c.op === "create_milestone").length,
            milestones.length,
            "every planned milestone is a proposed creation"
          );
          const itemIds = new Set(issues.map((i) => i.itemId));
          for (const m of milestones) {
            for (const id of arr(m.issueIds, "issueIds").map(String)) {
              j.expect(
                itemIds.has(id),
                `milestone "${String(m.title)}" only holds items of the project, found ${id}`
              );
            }
          }
          for (const c of proposed.filter((x) => x.op === "assign_milestone")) {
            j.expect(
              itemIds.has(String(c.target).replace(/^issue:/, "")),
              `an assignment only names an item of the project: ${String(c.target)}`
            );
          }
          if (exact) {
            j.expect(
              arr(data.discardedIssueIds, "discardedIssueIds").includes(INVENTED_ITEM),
              "the item the model made up was discarded and reported"
            );
            j.equal(
              proposed.filter((c) => c.op === "assign_milestone").length,
              issues.length,
              "every issue of the project is assigned to a milestone"
            );
            j.expect(
              milestones.every((m) => String(m.title).startsWith(INVENTED_ROADMAP_MILESTONE)),
              "the milestones are the ones the model planned"
            );
            j.equal(
              rec(data.itemsConsidered, "itemsConsidered"),
              { included: issues.length, total: issues.length },
              "the model saw every item of the project"
            );
          }
          j.expect(
            preview.nextActions.some((n) => n.args.apply === true),
            "the preview offers the call that creates the milestones"
          );
          await checkNextActions(ctx, preview.nextActions, "plan_project_roadmap preview", {
            execute: false,
          });
          const after = await milestoneTitles();
          for (const m of milestones) {
            const title = str(m.title, "milestone title");
            j.expect(
              before.has(title) || !after.has(title),
              `the preview did not create the milestone "${title}"`
            );
          }
        }
      );
    }

    // ---- ai_plan: risk and roadmap ----------------------------------------------------------

    await j.step(
      "Decision: assess_risk flags an overcommitted sprint far above a comfortable one",
      async () => {
        const { meta: _meta, ...capacity } = await aiRead(ctx, "ai_plan", {
          action: "calculate_capacity",
          velocity: 20,
          teamMembers: [{ name: "Asha" }, { name: "Ben", availabilityPercent: 50 }],
        });
        const load = numberOf(capacity.recommendedLoad, "recommendedLoad");
        const items = (prefix: string, points: number[]): SprintItem[] =>
          points.map((p, n) => ({
            id: `${prefix}${n + 1}`,
            title: `${prefix} item ${n + 1}`,
            description: `${prefix} item ${n + 1} of the refunds sprint, with a clear scope.`,
            points: p,
            priority: "high",
          }));
        const assess = async (label: string, sprintItems: SprintItem[]) => {
          const result = await aiRead(ctx, "ai_plan", {
            action: "assess_risk",
            sprintItems,
            capacity,
          });
          expectModelAnswered(j, result, `assess_risk (${label})`);
          const score = numberOf(result.riskScore, "riskScore");
          j.expect(score >= 0 && score <= 100, `the risk score is 0-100: ${score}`);
          const risks = arr(result.risks, "risks").map((r, n) => rec(r, `risk ${n}`));
          const riskIds = new Set(risks.map((r) => str(r.id, "risk id")));
          const itemIds = new Set(sprintItems.map((i) => i.id));
          for (const r of risks) {
            for (const id of arr(r.relatedItems, "relatedItems").map(String)) {
              j.expect(
                itemIds.has(id),
                `risk "${String(r.title)}" names a sprint item, found "${id}"`
              );
            }
          }
          const mitigations = arr(result.mitigations, "mitigations").map((m, n) =>
            rec(m, `mitigation ${n}`)
          );
          for (const m of mitigations) {
            j.expect(
              riskIds.has(String(m.riskId)),
              `a mitigation answers a real risk: ${String(m.riskId)}`
            );
          }
          return { score, risks, mitigations, overall: result.overallRisk, itemIds };
        };
        const heavy = Math.max(8, Math.ceil(load / 2));
        const over = await assess(
          "overcommitted",
          items("over", [heavy, Math.ceil(load / 2), Math.ceil(load / 2)])
        );
        const calm = await assess(
          "comfortable",
          items("calm", [Math.max(1, Math.floor(load / 5)), Math.max(1, Math.floor(load / 5))])
        );
        j.expect(
          over.score > calm.score,
          `an overcommitted sprint (${over.score}) is riskier than a comfortable one (${calm.score})`
        );
        if (exact) {
          j.equal(over.overall, "high", "150% of capacity is a high risk");
          j.equal(calm.overall, "low", "40% of capacity is a low risk");
          const capacityRisk = over.risks.find((r) => r.category === "capacity");
          j.expect(capacityRisk !== undefined, "the overcommitment is reported as a capacity risk");
          j.equal(
            arr(capacityRisk?.relatedItems, "relatedItems").length,
            over.itemIds.size,
            "the capacity risk names every item of the sprint"
          );
          j.equal(calm.risks.length, 0, "a comfortable sprint carries no risk");
          j.equal(over.mitigations.length, over.risks.length, "every risk has a mitigation");
        }
      }
    );

    await j.step(
      "Decision: generate_roadmap phases the requirements in order and generate_visualization mirrors it",
      async () => {
        const newest = await newestIssueNumber(ctx);
        const result = await aiRead(ctx, "ai_plan", {
          action: "generate_roadmap",
          requirements: ROADMAP_REQUIREMENTS.map((r) => `- ${r}`).join("\n"),
          constraints: { velocity: 20, sprintDurationWeeks: 2, teamSize: 3 },
        });
        expectModelAnswered(j, result, "generate_roadmap");
        const phases = arr(result.phases, "phases").map((p, n) => rec(p, `phase ${n}`));
        const milestones = arr(result.milestones, "milestones").map((m, n) =>
          rec(m, `milestone ${n}`)
        );
        const edges = arr(result.dependencies, "dependencies").map((d, n) =>
          rec(d, `dependency ${n}`)
        );
        j.expect(phases.length >= 1, "the requirements are phased");
        j.equal(phases[0]?.startWeek, 1, "the roadmap starts in week 1");
        for (const [n, p] of phases.entries()) {
          if (n === 0) continue;
          j.equal(
            p.startWeek,
            numberOf(phases[n - 1]?.endWeek, "endWeek") + 1,
            `phase ${n + 1} starts the week after phase ${n} ends`
          );
        }
        const timeline = rec(result.timeline, "timeline");
        j.equal(
          timeline.totalWeeks,
          phases[phases.length - 1]?.endWeek,
          "the timeline ends when the last phase ends"
        );
        const days =
          (Date.parse(str(timeline.endDate, "endDate")) -
            Date.parse(str(timeline.startDate, "startDate"))) /
          86_400_000;
        j.expect(
          Math.abs(days - numberOf(timeline.totalWeeks, "totalWeeks") * 7) <= 1,
          `the dates span the weeks: ${days} days for ${String(timeline.totalWeeks)} weeks`
        );
        j.expect(
          !/^Fallback/i.test(str(result.reasoning, "reasoning")),
          "the structure is the model's, not the fallback of an unavailable one"
        );
        if (exact) {
          j.equal(phases.length, 2, "four requirements make two phases");
          j.equal(
            phases.flatMap((p) => arr(p.objectives, "objectives").map(String)),
            ROADMAP_REQUIREMENTS,
            "every requirement lands in exactly one phase, in order"
          );
          const milestoneIds = new Set(milestones.map((m) => str(m.id, "milestone id")));
          for (const m of milestones) {
            j.expect(
              phases.some((p) => p.id === m.phaseId),
              `milestone "${String(m.title)}" belongs to a phase of the roadmap`
            );
          }
          for (const e of edges) {
            j.expect(
              milestoneIds.has(String(e.fromMilestoneId)) &&
                milestoneIds.has(String(e.toMilestoneId)),
              "a milestone dependency joins two milestones of the roadmap"
            );
          }
        }

        const { meta: _meta, ...roadmap } = result;
        const chart = await aiRead(ctx, "ai_plan", { action: "generate_visualization", roadmap });
        const spent = metaOf(chart, "generate_visualization");
        j.expect(
          !spent.degraded && spent.inputTokens === 0 && spent.outputTokens === 0,
          "a visualization is pure computation: no model, no tokens"
        );
        const bars = arr(chart.phases, "chart phases").map((p, n) => rec(p, `chart phase ${n}`));
        j.equal(
          bars.map((b) => [b.id, b.startWeek, b.endWeek]),
          phases.map((p) => [p.id, p.startWeek, p.endWeek]),
          "the chart draws every phase over its own weeks"
        );
        j.equal(chart.totalWeeks, timeline.totalWeeks, "the chart spans the roadmap's weeks");
        j.equal(
          arr(chart.dependencies, "chart dependencies")
            .map((d) => `${String(rec(d, "edge").from)}>${String(rec(d, "edge").to)}`)
            .sort(),
          edges.map((e) => `${String(e.fromMilestoneId)}>${String(e.toMilestoneId)}`).sort(),
          "the chart draws the roadmap's milestone dependencies"
        );
        for (const m of arr(chart.milestones, "chart milestones").map((x, n) =>
          rec(x, `chart milestone ${n}`)
        )) {
          const phase = bars.find((b) => b.id === m.phaseId);
          j.expect(
            phase !== undefined,
            `chart milestone "${String(m.title)}" sits in a drawn phase`
          );
          const week = numberOf(m.week, "week");
          j.expect(
            week >= 1 && week <= numberOf(phase?.endWeek, "phase end"),
            `chart milestone "${String(m.title)}" falls inside its phase (week ${week})`
          );
        }
        j.equal(await newestIssueNumber(ctx), newest, "a roadmap is a plan: no issue was created");
      }
    );

    // ---- the fake model, as the product saw it -----------------------------------------------

    if (exact && stats0) {
      await j.step(
        "Decision: every prompt was answered by its own deterministic answer, schema-valid, none by the generic fallback",
        async () => {
          const stats = await fakeStats();
          const delta = (kind: string) => (stats.byKind[kind] ?? 0) - (stats0.byKind[kind] ?? 0);
          for (const kind of [
            "feature-analysis",
            "tasks",
            "complexity",
            "subtasks",
            "enrichment-sections",
            "related",
            "triage",
            "risk",
            "requirements",
            "roadmap-structure",
            "roadmap-plan",
          ]) {
            j.expect(delta(kind) >= 1, `the model answered a "${kind}" prompt during this journey`);
          }
          for (const kind of Object.keys(stats.byKind)) {
            if (kind.startsWith("generic(")) {
              j.equal(delta(kind), 0, `no prompt fell through to the generic answer ${kind}`);
            }
          }
          j.equal(
            stats.invalidAnswers,
            stats0.invalidAnswers,
            "every answer matched the schema the product asked for"
          );
        }
      );
    }
  },
});
