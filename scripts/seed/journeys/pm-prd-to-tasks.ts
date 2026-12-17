import { FAULT_INVALID_EDGES } from "../fake-llm/kinds";
import { aiModeInUse } from "../runtime/ai-mode";
import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, tagged } from "../runtime/util";
import { need } from "../state";
import {
  act,
  arr,
  checkNextActions,
  dataOf,
  int,
  listAll,
  type Outcome,
  parseNextActions,
  rec,
  str,
} from "./support";
import {
  aiAct,
  aiRead,
  expectModelAnswered,
  expectValidPlan,
  fakeCursor,
  fakeRequestsSince,
  isFakeMode,
  metaOf,
  skipWithoutAi,
} from "./support-ai";

const JOURNEY = "pm-prd-to-tasks";
const DOMAIN = `journey:${JOURNEY}`;

const IDEA =
  "Instant card refunds. Customers get their money back within seconds, " +
  "every refund is idempotent and auditable.";
const INDUSTRY = "Regulated payments (card refunds, PCI-DSS)";
const MAX_TASKS = 8;

/** The PRD's features as the stored markdown lists them: `### Title (priority, complexity: n)`. */
function featureTitles(markdown: string): string[] {
  return [
    ...markdown.matchAll(/^### (.+?) \((?:critical|high|medium|low), complexity: \d+\)/gm),
  ].map((m) => m[1] ?? "");
}

/** A task as `materialize_tasks` takes it: the plan's fields, nothing the planner added on the side. */
function planTask(task: Json): Json {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    complexity: task.complexity,
    estimatedHours: task.estimatedHours,
    priority: task.priority,
    dependencies: Array.isArray(task.dependencies)
      ? task.dependencies.map((d) => {
          const dep = rec(d, "dependency");
          return { id: dep.id, type: dep.type };
        })
      : [],
    acceptanceCriteria: task.acceptanceCriteria,
    tags: task.tags,
  };
}

async function issuesWithLabel(ctx: SeedContext, label: string): Promise<Json[]> {
  return (
    await listAll(ctx, "manage_issues", {
      action: "list",
      labels: [label],
      status: "all",
      limit: 100,
    })
  ).items;
}

/** PRD issues whose title carries this journey's name, newest first. */
async function prdIssues(ctx: SeedContext, name: string): Promise<Json[]> {
  const { items } = await listAll(ctx, "manage_issues", {
    action: "list",
    labels: ["prd"],
    status: "all",
    limit: 100,
  });
  return items.filter((i) => typeof i.title === "string" && i.title.includes(name));
}

/**
 * PM turns an idea into delivered work with the AI: a PRD (previewed, then stored), a task plan from it
 * (valid dependencies, bottom-up order), and the plan as issues that are the PRD's own, wired to the board
 * and to each other - once, however often the PM presses the button.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project"],
  tiers: ["smoke", "full"],
  estimatePoints: 160,
  async run(ctx: SeedContext, j: JourneyRunner) {
    if (skipWithoutAi(j, "PRD to tasks to issues needs a model")) return;
    const exact = isFakeMode();
    const projectId = need(ctx.shared, "project.id");
    const runTag = need(ctx.shared, "labels.runTag");
    const prdName = tagged(ctx, "Instant Card Refunds");

    const draftArgs = {
      action: "draft_prd",
      projectIdea: IDEA,
      projectName: prdName,
      author: "seed-pm",
      industryContext: INDUSTRY,
      targetUsers: ["Support agents", "Finance operators"],
      timeline: "6 weeks",
      complexity: "medium",
    };

    let prdNumber = "";
    let prdMarkdown = "";
    let plan: Json[] = [];

    await j.step(
      "Decision: a PRD draft written for an industry is a preview - nothing is stored",
      async () => {
        const before = (await prdIssues(ctx, prdName)).length;
        const since = exact ? await fakeCursor() : 0;
        const draft = await aiAct(ctx, "ai_generate", { ...draftArgs, includeResearch: true });
        const data = dataOf(draft, "draft_prd preview");
        j.equal(rec(data.changes, "changes").mode, "preview", "the draft is a preview");
        j.equal(
          arr(rec(data.changes, "changes").applied, "applied").length,
          0,
          "a preview applies nothing"
        );
        j.expect(
          data.stored === undefined && data.issueNumber === undefined,
          "a preview names no stored PRD"
        );
        const markdown = str(data.markdown, "draft markdown");
        j.expect(markdown.includes(`# ${prdName}`), "the PRD carries the name the PM gave it");
        expectModelAnswered(j, data, "draft_prd");

        const research = rec(data.research, "research");
        if (exact || aiModeInUse() === "claude-cli") {
          j.equal(research.included, true, "research was requested and a research model answered");
        } else {
          j.expect(
            research.included === true || typeof research.caveat === "string",
            "research is either included or its absence is explained"
          );
        }
        if (exact) {
          j.expect(
            markdown.includes("Written for the Regulated payments"),
            "the industry context shaped the PRD the model wrote"
          );
          const { requests } = await fakeRequestsSince(since);
          const prdPrompt = requests.find((r) => r.kind === "prd");
          j.expect(prdPrompt !== undefined, "the PRD was written by the PRD model");
          j.expect(
            prdPrompt?.user.includes(
              `INDUSTRY CONTEXT (write the PRD for this domain):\n${INDUSTRY}`
            ),
            "the model was told the industry context"
          );
          j.expect(
            prdPrompt?.user.includes("MARKET RESEARCH"),
            "the research notes reached the PRD prompt"
          );
          j.expect(
            requests.some((r) => r.kind === "research-notes"),
            "the research model was asked for market notes"
          );
        }
        // The offer to store it is a spec-valid call (validated, not run: running it writes).
        await checkNextActions(ctx, draft.nextActions, "draft_prd preview", { execute: false });
        j.expect(
          draft.nextActions.some((n) => n.args.apply === true),
          "the preview offers the call that stores it"
        );
        j.equal((await prdIssues(ctx, prdName)).length, before, "the preview created no issue");
      }
    );

    await j.step(
      "Decision: applying the draft stores exactly one PRD issue the PM can read back by number",
      async () => {
        const before = (await prdIssues(ctx, prdName)).length;
        ctx.manifest.intend({ domain: DOMAIN, kind: "issue", tag: prdName });
        let applied: Outcome;
        try {
          applied = await aiAct(ctx, "ai_generate", { ...draftArgs, apply: true });
        } catch (error) {
          ctx.manifest.abandon({ domain: DOMAIN, kind: "issue", tag: prdName });
          throw error;
        }
        const data = dataOf(applied, "draft_prd apply");
        prdNumber = String(data.issueNumber);
        j.expect(
          /^[1-9]\d*$/.test(prdNumber),
          `the PRD is named by its issue number, got ${prdNumber}`
        );
        ctx.manifest.record({
          domain: DOMAIN,
          kind: "issue",
          id: prdNumber,
          number: Number(prdNumber),
          tag: prdName,
          cleanup: {
            tool: "manage_issues",
            args: { action: "update", issueId: prdNumber, status: "closed" },
          },
        });
        j.equal(rec(data.changes, "changes").mode, "applied", "the apply call writes");
        j.equal(
          arr(rec(data.changes, "changes").applied, "applied").length,
          1,
          "exactly one change was written: the PRD issue"
        );
        // Findable by the sweep if the run dies: the run label next to the PRD label.
        await act(ctx, "manage_issues", {
          action: "update",
          issueId: prdNumber,
          labels: ["prd", runTag],
        });

        const found = await pollUntil(
          "the PRD shows in the PRD list",
          () => prdIssues(ctx, prdName),
          (items) => items.length >= before + 1,
          { timeoutMs: 20_000, everyMs: 2_000 }
        );
        j.equal(found.length, before + 1, "one PRD issue was added");

        const read = dataOf(
          await act(ctx, "ai_generate", { action: "get_prd", prd: prdNumber }),
          "get_prd"
        );
        prdMarkdown = str(read.markdown, "stored PRD markdown");
        j.equal(read.issueNumber, prdNumber, "get_prd answers for the number it was asked");
        j.equal(read.state, "open", "a stored PRD is open work");
        j.expect(
          prdMarkdown.includes(`# ${prdName}`),
          "the stored body is the PRD the draft described"
        );
        j.expect(
          featureTitles(prdMarkdown).length >= 1,
          "the stored PRD lists its features in the form the planner reads"
        );
        await checkNextActions(ctx, applied.nextActions, "draft_prd apply", { execute: false });
        const next = applied.nextActions.map((n) => String(n.args.action));
        j.expect(
          next.includes("get_prd") && next.includes("generate_tasks"),
          `the stored PRD offers reading it and planning its tasks, offers ${next.join(", ")}`
        );
      },
      { critical: true }
    );

    await j.step(
      "Decision: a PRD revision previews first and, applied, rewrites the same issue",
      async () => {
        const countBefore = (await prdIssues(ctx, prdName)).length;
        const revise = {
          action: "revise_prd",
          prd: prdNumber,
          enhancementType: "technical",
          focusAreas: ["idempotency"],
        };
        const preview = await aiAct(ctx, "ai_generate", revise);
        const previewData = dataOf(preview, "revise_prd preview");
        j.equal(rec(previewData.changes, "changes").mode, "preview", "the revision is a preview");
        j.expect(
          str(previewData.markdown, "revised markdown") !== prdMarkdown,
          "the revision is different from the stored PRD"
        );
        expectModelAnswered(j, previewData, "revise_prd preview");
        const untouched = dataOf(
          await act(ctx, "ai_generate", { action: "get_prd", prd: prdNumber }),
          "get_prd after preview"
        );
        j.equal(untouched.markdown, prdMarkdown, "the preview left the stored PRD as it was");

        const applied = dataOf(
          await aiAct(ctx, "ai_generate", { ...revise, apply: true }),
          "revise_prd apply"
        );
        j.equal(rec(applied.changes, "changes").mode, "applied", "the apply call writes");
        const revised = dataOf(
          await act(ctx, "ai_generate", { action: "get_prd", prd: prdNumber }),
          "get_prd after revision"
        );
        j.equal(revised.issueNumber, prdNumber, "the revision is the same issue");
        j.expect(revised.markdown !== prdMarkdown, "the stored body was rewritten");
        if (exact) {
          j.expect(
            String(revised.markdown).includes("idempotency"),
            "the focus area the PM named is in the revised PRD"
          );
        }
        j.equal((await prdIssues(ctx, prdName)).length, countBefore, "a revision adds no issue");
        prdMarkdown = str(revised.markdown, "revised markdown");
      }
    );

    const checkPlan = (tasks: Json[], what: string): void => {
      j.expect(
        tasks.length >= 3,
        `${what}: a PRD yields a plan of several tasks, got ${tasks.length}`
      );
      j.atMost(tasks.length, MAX_TASKS, `${what}: the plan respects maxTasks`);
      expectValidPlan(j, tasks, what);
      for (const [i, task] of tasks.entries()) {
        const label = `${what} task ${String(task.id ?? i)}`;
        j.expect(str(task.title, `${label} title`).length > 0, `${label}: has a title`);
        const criteria = arr(task.acceptanceCriteria, `${label} acceptanceCriteria`);
        j.expect(criteria.length >= 1, `${label}: says how to know it is done`);
        for (const c of criteria) {
          j.expect(
            str(rec(c, `${label} criterion`).description, `${label} criterion`).length > 0,
            `${label}: acceptance criteria are not empty`
          );
        }
        const hours = task.estimatedHours;
        j.expect(typeof hours === "number" && hours > 0, `${label}: carries an estimate in hours`);
        const complexity = task.complexity;
        j.expect(
          typeof complexity === "number" && complexity >= 1 && complexity <= 10,
          `${label}: complexity is on the 1-10 scale`
        );
      }
    };

    await j.step(
      "Decision: the stored PRD becomes a task plan with valid dependencies",
      async () => {
        const planned = await aiRead(ctx, "ai_generate", {
          action: "generate_tasks",
          prd: prdNumber,
          maxTasks: MAX_TASKS,
          projectId,
        });
        plan = arr(planned.tasks, "plan tasks").map((t, i) => rec(t, `task ${i}`));
        checkPlan(plan, "plan from the stored PRD");
        j.equal(
          rec(planned.source, "source").issueNumber,
          prdNumber,
          "the plan says which PRD it came from"
        );
        const meta = expectModelAnswered(j, planned, "generate_tasks");
        if (exact) {
          j.expect(
            !meta.degraded,
            "a valid plan from the model is not reported as degraded (nothing was repaired)"
          );
          const titles = plan.map((t) => String(t.title));
          for (const feature of featureTitles(prdMarkdown)) {
            j.expect(
              titles.some((t) => t.includes(feature)),
              `PRD feature "${feature}" is covered by a task of the plan: ${titles.join(" | ")}`
            );
          }
        }
        const offered = parseNextActions(planned.nextActions, "generate_tasks nextActions");
        j.expect(
          offered.some((n) => n.args.action === "materialize_tasks" && n.args.dryRun === true),
          "the plan offers the dry run that previews its issues"
        );
        await checkNextActions(ctx, offered, "generate_tasks", { execute: false });
      },
      { critical: true }
    );

    await j.step("Decision: pasted PRD text yields a plan the same way", async () => {
      const content = [
        `# ${tagged(ctx, "Refund Notifications")}`,
        "",
        "## Overview",
        "Tell customers when a refund is on its way and when it has landed, by email and in the app.",
        "",
        "## Features",
        "### Refund status email (high, complexity: 3)",
        "Send an email when the refund is created and when it settles.",
        "### In-app refund tracker (medium, complexity: 4)",
        "Show the state of every refund in the customer's order history.",
      ].join("\n");
      const planned = await aiRead(ctx, "ai_generate", {
        action: "generate_tasks",
        prdContent: content,
        maxTasks: MAX_TASKS,
      });
      const tasks = arr(planned.tasks, "text plan tasks").map((t, i) => rec(t, `task ${i}`));
      checkPlan(tasks, "plan from pasted text");
      j.expect(planned.source === undefined, "pasted text has no stored PRD to name as its source");
      expectModelAnswered(j, planned, "generate_tasks (text)");
      if (exact) {
        const titles = tasks.map((t) => String(t.title));
        for (const feature of ["Refund status email", "In-app refund tracker"]) {
          j.expect(
            titles.some((t) => t.includes(feature)),
            `feature "${feature}" of the pasted PRD is covered by a task: ${titles.join(" | ")}`
          );
        }
      }
      await checkNextActions(
        ctx,
        parseNextActions(planned.nextActions, "generate_tasks nextActions"),
        "generate_tasks (text)",
        { execute: false }
      );
    });

    if (exact) {
      await j.step(
        "Decision: a plan whose model got a dependency wrong is repaired and says so",
        async () => {
          const planned = await aiRead(ctx, "ai_generate", {
            action: "generate_tasks",
            prdContent: [
              `# ${tagged(ctx, "Faulty Plan")}`,
              "",
              "## Overview",
              `${FAULT_INVALID_EDGES} The model returns an unknown and a circular dependency for this one.`,
              "",
              "## Features",
              "### Alpha (high, complexity: 3)",
              "First.",
              "### Beta (high, complexity: 3)",
              "Second.",
            ].join("\n"),
          });
          const tasks = arr(planned.tasks, "faulty plan tasks").map((t, i) => rec(t, `task ${i}`));
          expectValidPlan(j, tasks, "repaired plan");
          const meta = metaOf(planned, "generate_tasks (faulty)");
          j.expect(meta.degraded, "a repaired plan is reported as degraded");
          j.expect(
            /dropped \d+ invalid task dependency edge/.test(meta.degradedReason ?? ""),
            `the repair is named in the reason: "${meta.degradedReason ?? ""}"`
          );
        }
      );
    }

    // ---- the plan as issues ------------------------------------------------
    // Journey-unique: the run tag itself labels every other journey's issues, so counting by it sees them.
    const labelPrefix = `${runTag}-prd2t`;
    let tasksForGithub: Json[] = [];
    let created: Json = {};
    const issueByTitle = new Map<string, { number: number; nodeId: string; phase: number }>();

    const materialize = (extra: Record<string, unknown>) =>
      act(ctx, "ai_generate", {
        action: "materialize_tasks",
        projectId,
        prd: prdNumber,
        tasks: tasksForGithub,
        labelPrefix,
        ...extra,
      });

    await j.step(
      "Decision: materializing previews first and then writes the plan once",
      async () => {
        tasksForGithub = plan.map(planTask);
        const dry = dataOf(await materialize({ dryRun: true }), "materialize dry run");
        j.equal(dry.dryRun, true, "the preview says it is a dry run");
        const planned = arr(dry.plan, "dry run plan").map((p, i) => rec(p, `plan ${i}`));
        j.equal(planned.length, tasksForGithub.length, "the preview lists every task");
        j.expect(
          planned.every((p) => p.action === "create"),
          "nothing exists yet, so every task would be created"
        );
        j.equal(arr(dry.issues, "dry run issues").length, 0, "a dry run creates no issue");
        j.equal(
          (await issuesWithLabel(ctx, labelPrefix)).filter((i) => i.title !== prdName).length,
          0,
          "a dry run leaves no issue behind"
        );

        const real = await materialize({ dryRun: false });
        created = dataOf(real, "materialize");
        j.expect(
          created.errors === undefined,
          `the plan was written without errors: ${JSON.stringify(created.errors)}`
        );
        const issues = arr(created.issues, "created issues").map((i, n) => rec(i, `issue ${n}`));
        j.equal(issues.length, tasksForGithub.length, "one issue per task");

        // Everything the run created has a way out, oldest first (cleanup replays newest first).
        for (const label of arr(rec(created.labels, "labels").created, "created labels")) {
          ctx.manifest.record({ domain: DOMAIN, kind: "label", id: String(label) });
        }
        for (const m of arr(created.milestones, "milestones").map((x, n) =>
          rec(x, `milestone ${n}`)
        )) {
          ctx.manifest.record({
            domain: DOMAIN,
            kind: "milestone",
            id: String(m.number),
            number: int(m.number, "milestone number"),
            cleanup: {
              tool: "manage_milestones",
              args: { action: "delete", milestoneId: String(m.number) },
            },
          });
        }
        for (const s of arr(created.sprints, "sprints").map((x, n) => rec(x, `sprint ${n}`))) {
          const sprintId = str(s.id, "sprint id");
          ctx.manifest.record({
            domain: DOMAIN,
            kind: "sprint",
            id: sprintId,
            cleanup: {
              tool: "manage_sprints",
              args: { action: "delete", projectId, sprintId, confirm: true },
            },
          });
        }
        for (const issue of issues) {
          const number = int(issue.number, "issue number");
          const nodeId = str(issue.id, "issue node id");
          ctx.manifest.record({
            domain: DOMAIN,
            kind: "issue",
            id: nodeId,
            number,
            nodeId,
            cleanup: {
              tool: "manage_issues",
              args: { action: "update", issueId: String(number), status: "closed" },
            },
          });
          issueByTitle.set(str(issue.title, "issue title"), {
            number,
            nodeId,
            phase: int(issue.phase, "issue phase"),
          });
        }
      },
      { critical: true }
    );

    await j.step(
      "Decision: the issues are the plan - ordered bottom-up, blocked by what they depend on, on the PRD and the board",
      async () => {
        const byId = new Map(tasksForGithub.map((t) => [String(t.id), t]));
        // Order: a task is never in an earlier phase than something it depends on.
        for (const task of tasksForGithub) {
          const mine = issueByTitle.get(String(task.title));
          j.expect(mine !== undefined, `task "${String(task.title)}" became an issue`);
          for (const dep of arr(task.dependencies, "dependencies").map((d) => rec(d, "dep"))) {
            const blocker = issueByTitle.get(String(byId.get(String(dep.id))?.title));
            j.expect(
              blocker !== undefined && mine !== undefined && blocker.phase < mine.phase,
              `"${String(task.title)}" is scheduled after what it depends on`
            );
          }
        }
        // Blocked-by edges on GitHub equal the plan's edges.
        let edges = 0;
        for (const task of tasksForGithub) {
          const mine = issueByTitle.get(String(task.title));
          if (!mine) continue;
          const expected = arr(task.dependencies, "dependencies")
            .map((d) => issueByTitle.get(String(byId.get(String(rec(d, "dep").id))?.title))?.number)
            .filter((n): n is number => n !== undefined)
            .sort((a, b) => a - b);
          edges += expected.length;
          const issue = dataOf(
            await act(ctx, "manage_issues", { action: "get", issueId: String(mine.number) }),
            `issue #${mine.number}`
          );
          const actual = (Array.isArray(issue.blockedBy) ? issue.blockedBy.map(Number) : []).sort(
            (a, b) => a - b
          );
          j.equal(
            actual,
            expected,
            `"${String(task.title)}" is blocked by exactly its plan dependencies`
          );
          j.expect(
            arr(issue.labels, "labels").includes(labelPrefix),
            `"${String(task.title)}" carries the run label`
          );
          j.expect(
            issue.milestoneId !== undefined,
            `"${String(task.title)}" belongs to its phase's milestone`
          );
        }
        const deps = rec(created.dependencies, "dependencies");
        j.equal(arr(deps.created, "created edges").length, edges, "every plan edge was written");
        j.equal(arr(deps.failed, "failed edges").length, 0, "no edge failed");

        // The PRD owns its tasks.
        const prd = dataOf(
          await act(ctx, "ai_generate", { action: "get_prd", prd: prdNumber }),
          "get_prd"
        );
        const subTitles = arr(prd.tasks, "PRD tasks")
          .map((t) => String(rec(t, "PRD task").title))
          .sort();
        j.equal(
          subTitles,
          [...issueByTitle.keys()].sort(),
          "the PRD lists exactly the plan's issues as its tasks"
        );

        // On the board: agents claim project items.
        const wanted = new Set([...issueByTitle.values()].map((i) => i.nodeId));
        await pollUntil(
          "the plan's issues show on the project board",
          async () => {
            const { items } = await listAll(ctx, "manage_project", {
              action: "list_items",
              projectId,
              limit: 100,
            });
            return new Set(
              items.flatMap((i) => (typeof i.contentId === "string" ? [i.contentId] : []))
            );
          },
          (seen) => [...wanted].every((id) => seen.has(id)),
          { initialDelayMs: 3_000, timeoutMs: 60_000 }
        );

        j.expect(arr(created.milestones, "milestones").length >= 1, "phases became milestones");
        j.expect(arr(created.sprints, "sprints").length >= 1, "phases became sprints");
      }
    );

    await j.step(
      "Decision: pressing the button again changes nothing, and a half-wired issue is repaired",
      async () => {
        const total = tasksForGithub.length;
        const countBefore = (await issuesWithLabel(ctx, labelPrefix)).filter(
          (i) => i.title !== prdName
        ).length;
        const edgeCount = arr(rec(created.dependencies, "dependencies").created, "edges").length;
        const firstMilestones = arr(created.milestones, "milestones").map(
          (m) => rec(m, "m").number
        );
        const firstSprints = arr(created.sprints, "sprints").map((s) => rec(s, "s").id);

        // GitHub lists a new iteration a moment late; a rerun must find what the first run made.
        await pollUntil(
          "the sprints the first run created are listed",
          async () =>
            (
              await listAll(ctx, "manage_sprints", { action: "list", projectId, limit: 100 })
            ).items.map((s) => s.id),
          (ids) => firstSprints.every((id) => ids.includes(id)),
          { timeoutMs: 45_000, everyMs: 3_000 }
        );

        const again = dataOf(await materialize({ dryRun: false }), "materialize again");
        j.equal(arr(again.issues, "issues").length, 0, "a rerun creates no issue");
        j.equal(
          arr(again.skipped, "skipped").length,
          total,
          "every task is reported as already there"
        );
        j.equal(arr(again.repaired, "repaired").length, 0, "a complete issue needs no repair");
        const edges = rec(again.dependencies, "dependencies");
        j.equal(arr(edges.created, "edges").length, 0, "a rerun writes no edge");
        j.equal(
          arr(edges.skipped, "skipped edges").length,
          edgeCount,
          "every edge is reported as existing"
        );
        j.equal(
          arr(again.milestones, "milestones").map((m) => rec(m, "m").number),
          firstMilestones,
          "a rerun reuses the milestones"
        );
        j.equal(
          arr(again.sprints, "sprints").map((s) => rec(s, "s").id),
          firstSprints,
          "a rerun reuses the sprints"
        );
        j.equal(
          (await issuesWithLabel(ctx, labelPrefix)).filter((i) => i.title !== prdName).length,
          countBefore,
          "the repository holds the same number of plan issues"
        );

        // A run that died between creating an issue and putting it on the board.
        const victim = tasksForGithub[tasksForGithub.length - 1] as Json;
        const victimIssue = issueByTitle.get(String(victim.title));
        j.expect(victimIssue !== undefined, "the last task has an issue");
        if (!victimIssue) return;
        const item = (
          await listAll(ctx, "manage_project", { action: "list_items", projectId, limit: 100 })
        ).items.find((i) => i.contentId === victimIssue.nodeId);
        j.expect(isRecord(item), "the issue is on the board before the damage");
        await act(ctx, "manage_project", {
          action: "remove_item",
          projectId,
          itemId: str(item?.id, "project item id"),
        });
        const repairedRun = dataOf(
          await materialize({ dryRun: false }),
          "materialize after damage"
        );
        const repaired = arr(repairedRun.repaired, "repaired").map((r, i) =>
          rec(r, `repaired ${i}`)
        );
        j.equal(repaired.length, 1, "exactly the damaged issue is repaired");
        j.equal(
          repaired[0]?.title,
          victim.title,
          "the repaired issue is the one that lost its board item"
        );
        j.expect(
          arr(repaired[0]?.repairs, "repairs").includes("project item"),
          "the repair put the issue back on the board"
        );
        j.equal(arr(repairedRun.skipped, "skipped").length, total - 1, "the rest are untouched");
        j.equal(arr(repairedRun.issues, "issues").length, 0, "repairing creates no new issue");
        await pollUntil(
          "the repaired issue is on the board again",
          async () =>
            (
              await listAll(ctx, "manage_project", { action: "list_items", projectId, limit: 100 })
            ).items.some((i) => i.contentId === victimIssue.nodeId),
          (on) => on,
          { timeoutMs: 45_000, everyMs: 3_000, initialDelayMs: 2_000 }
        );
        j.equal(
          (await issuesWithLabel(ctx, labelPrefix)).filter((i) => i.title !== prdName).length,
          countBefore,
          "still the same plan issues, no duplicates"
        );
      }
    );
  },
});
