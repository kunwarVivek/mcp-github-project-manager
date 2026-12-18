import { createHash } from "node:crypto";
import { DependencyGraph } from "../analysis/DependencyGraph";
import { type TaskComplexity, type TaskPriority, TaskStatus } from "../domain/ai-task-types";
import { reportProgress } from "../domain/progress";
import { countOf } from "../domain/text";
import type { ProjectManagementService } from "./ProjectManagementService";
import { ensureLabel } from "./utils/ensureLabel";

export interface MaterializeTaskInput {
  id?: string;
  title: string;
  description: string;
  complexity?: number;
  estimatedHours?: number;
  priority?: string;
  dependencies?: Array<{ id: string; type?: string; description?: string }>;
  acceptanceCriteria?: Array<{ id?: string; description: string; completed?: boolean }>;
  tags?: string[];
}

export interface MaterializeTasksParams {
  tasks?: MaterializeTaskInput[];
  projectId?: string;
  labelPrefix?: string;
  addToProject?: boolean;
  prdContent?: string;
  /**
   * The stored PRD (issue number, digit string) these tasks come from. Every created issue
   * names it in its body and becomes its sub-issue, and it scopes the idempotency key: two PRDs
   * that share a task title get two issues, one each.
   */
  prd?: string;
  /** Return the plan (phases, issues that would be created or reused) and write nothing. */
  dryRun?: boolean;
}

export interface MaterializePlannedTask {
  taskId: string;
  title: string;
  phase: number;
  phaseName: string;
  /** `create` = a new issue; `exists` = an issue from an earlier run is reused. */
  action: "create" | "exists";
  existingIssueNumber?: number;
}

export interface MaterializeResult {
  dryRun: boolean;
  summary: string;
  phases: number;
  executionOrder: string[];
  criticalPath: string[];
  plan: MaterializePlannedTask[];
  milestones: Array<{ id: string; number: number; title: string; phase: number }>;
  sprints: Array<{ id: string; title: string; phase: number }>;
  issues: Array<{ id: string; number: number; title: string; phase: number; milestone: string }>;
  /** Tasks whose issue already existed from an earlier run and was complete; nothing was written for them. */
  skipped: Array<{ title: string; issueNumber: number }>;
  /**
   * Tasks whose issue existed from an earlier run but was half-created (not a project item, not
   * linked to its PRD, without its milestone, sprint or labels); the missing pieces were written
   * now, each named in `repairs`. Something the issue already has is left as it is.
   */
  repaired: Array<{ title: string; issueNumber: number; repairs: string[] }>;
  errors?: Array<{ title: string; error: string }>;
  /**
   * Native "blocked by" edges between the materialized issues. Written
   * idempotently: an edge that already exists is reported under `skipped`.
   */
  dependencies: {
    created: MaterializedEdge[];
    skipped: Array<MaterializedEdge & { reason: string }>;
    failed: Array<{ task: string; blockedBy: string; error: string }>;
  };
  /** Labels the issues apply: created here, already present, or failed to create. */
  labels: {
    created: string[];
    existing: string[];
    failed: Array<{ label: string; error: string }>;
  };
  projectId: string;
}

/** One blocked-by edge: `task` (issue #`issueNumber`) is blocked by `blockedBy`. */
export interface MaterializedEdge {
  task: string;
  blockedBy: string;
  issueNumber: number;
  blockedByIssueNumber: number;
}

const PHASE_NAMES = [
  "Foundation",
  "Core Implementation",
  "Integration",
  "Polish & Testing",
  "Delivery",
];

/**
 * Idempotency marker embedded in every materialized issue body. It is derived
 * from project + label prefix + normalized title (+ the PRD when the tasks belong to one),
 * so re-running the same plan finds the issue it created before and reuses it, while the
 * same title under another PRD is a different task.
 */
export function materializeKey(
  projectId: string,
  labelPrefix: string,
  title: string,
  prd?: string
): string {
  return createHash("sha1")
    .update(
      `${projectId}\n${labelPrefix}\n${title.trim().toLowerCase()}${prd ? `\nprd:${prd}` : ""}`
    )
    .digest("hex")
    .slice(0, 16);
}

/** Labels one task's issue is created with. */
function labelsForTask(
  task: MaterializeTaskInput,
  labelPrefix: string,
  phaseIdx: number
): string[] {
  const labels: string[] = [labelPrefix, `phase:${phaseIdx + 1}`];
  if (task.priority) labels.push(`priority:${task.priority}`);
  if (task.tags) labels.push(...task.tags.slice(0, 3));
  return labels;
}

/** An issue an earlier call wrote: its node id and number, and what it carries of the task's plan. */
interface KnownIssue {
  id: string;
  number: number;
  labels: string[];
  /** Node id of its milestone, when it has one. */
  milestoneId?: string;
}

const emptyDependencies = (): MaterializeResult["dependencies"] => ({
  created: [],
  skipped: [],
  failed: [],
});
const emptyLabels = (): MaterializeResult["labels"] => ({ created: [], existing: [], failed: [] });

const markerOf = (key: string) => `<!-- materialize-key:${key} -->`;

/** The labels of `wanted` the issue does not carry (all of them when it does not exist yet). */
const missingFrom = (wanted: string[], known?: { labels: string[] }): string[] =>
  wanted.filter((l) => !known?.labels.includes(l));

/** The run in flight (or last queued) per `materialize` lock key. */
const inFlight = new Map<string, Promise<void>>();

/**
 * Plan and materialize generated tasks as a GitHub project hierarchy:
 * dependency analysis -> phases (milestones) -> sprints -> issues -> project items.
 * Re-running with the same input reuses existing milestones, sprints and issues.
 */
export class TaskMaterializationService {
  constructor(private readonly pms: ProjectManagementService) {}

  /**
   * Runs are serialized per project + label prefix + PRD: a retry that overlaps a run still in
   * flight reads its marker lookup only after that run finished, so it finds every issue it wrote.
   */
  async materialize(args: MaterializeTasksParams): Promise<MaterializeResult> {
    const lockKey = `${args.projectId}|${args.labelPrefix ?? "ai-generated"}|${args.prd ?? ""}`;
    const previous = inFlight.get(lockKey) ?? Promise.resolve();
    const run = previous.then(() => this.materializeUnlocked(args));
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    inFlight.set(lockKey, tail);
    try {
      return await run;
    } finally {
      if (inFlight.get(lockKey) === tail) inFlight.delete(lockKey);
    }
  }

  private async materializeUnlocked(args: MaterializeTasksParams): Promise<MaterializeResult> {
    const { tasks, projectId, labelPrefix = "ai-generated", prdContent, prd } = args;
    const dryRun = args.dryRun === true;

    if (!projectId) {
      throw new Error(
        "projectId is required: agents can only claim issues that are items of a project"
      );
    }
    if (!tasks || tasks.length === 0) {
      throw new Error("tasks must contain at least one task to materialize");
    }

    const svc = this.pms;
    const errors: Array<{ title: string; error: string }> = [];

    // ── 1. Dependency graph, bottom-up order ──────────────────────
    const graph = new DependencyGraph();
    const taskMap = new Map<string, MaterializeTaskInput>();
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const taskId = task.id || `task-${i}`;
      taskMap.set(taskId, task);
      graph.addTask({
        id: taskId,
        title: task.title,
        description: task.description,
        complexity: (task.complexity || 5) as TaskComplexity,
        estimatedHours: task.estimatedHours || 8,
        priority: (task.priority || "medium") as TaskPriority,
        status: TaskStatus.PENDING,
        dependencies: (task.dependencies || []).map((d) => ({
          id: d.id,
          type: (d.type || "blocks") as "blocks" | "depends_on" | "related_to",
          description: d.description,
        })),
        acceptanceCriteria: (task.acceptanceCriteria || []).map((ac, n) => ({
          id: ac.id || `ac-${n}`,
          description: ac.description,
          completed: ac.completed ?? false,
        })),
        tags: task.tags || [],
        aiGenerated: true,
        subtasks: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    // Only the caller's explicit dependencies are used: implicit keyword
    // detection creates bidirectional edges (cycles) for overlapping tasks.
    const analysis = graph.analyze();

    let phases: string[][];
    if (analysis.cycles.length > 0) {
      phases = [Array.from(taskMap.keys())];
      errors.push({
        title: "Dependency analysis",
        error: `Circular dependencies detected: ${analysis.cycles.map((c) => c.join("→")).join("; ")}. All tasks placed in a single phase.`,
      });
    } else if (analysis.parallelGroups.length > 0) {
      phases = analysis.parallelGroups;
    } else {
      phases = [Array.from(taskMap.keys())];
    }

    // ── 2. Look up what an earlier run already created ───────────
    const existingByKey = new Map<string, KnownIssue>();
    const markerRe = /<!-- materialize-key:([0-9a-f]{16}) -->/;
    // Every issue this tool creates carries the label prefix, so the lookup pages
    // through exactly that set (not the whole repository, and not a capped list).
    let cursor: string | undefined;
    do {
      const page = await svc.issues.listIssuesPaged({
        status: "all",
        labels: [labelPrefix],
        sort: "created",
        direction: "asc",
        limit: 100,
        cursor,
      });
      for (const issue of page.items) {
        const m = markerRe.exec(issue.description ?? "");
        if (m) {
          existingByKey.set(m[1], {
            id: issue.id,
            number: issue.number,
            labels: issue.labels,
            milestoneId: issue.milestoneId,
          });
        }
      }
      cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : undefined;
    } while (cursor);

    const plan: MaterializePlannedTask[] = [];
    phases.forEach((phaseTaskIds, phaseIdx) => {
      for (const taskId of phaseTaskIds) {
        const task = taskMap.get(taskId);
        if (!task) continue;
        const existing = existingByKey.get(materializeKey(projectId, labelPrefix, task.title, prd));
        plan.push({
          taskId,
          title: task.title,
          phase: phaseIdx,
          phaseName: PHASE_NAMES[phaseIdx] || `Phase ${phaseIdx + 1}`,
          action: existing ? "exists" : "create",
          existingIssueNumber: existing?.number,
        });
      }
    });

    const base = {
      phases: phases.length,
      executionOrder: analysis.executionOrder,
      criticalPath: analysis.criticalPath,
      plan,
      projectId,
    };

    if (dryRun) {
      const toCreate = plan.filter((p) => p.action === "create").length;
      return {
        ...base,
        dryRun: true,
        summary: `Dry run: ${countOf(toCreate, "issue")} would be created and ${plan.length - toCreate} reused across ${countOf(phases.length, "phase")}; nothing was written`,
        milestones: [],
        sprints: [],
        issues: [],
        skipped: [],
        repaired: [],
        dependencies: emptyDependencies(),
        labels: emptyLabels(),
        errors: errors.length > 0 ? errors : undefined,
      };
    }

    // ── 2b. Pre-create the labels the new issues apply ───────────
    // An issue create silently drops a label that does not exist, so every
    // missing label is created first (once, however many issues use it).
    const labelReport = emptyLabels();
    // A task an earlier call created needs the labels it still lacks, so those are created too.
    const wanted = new Set<string>();
    plan.forEach((p) => {
      const task = taskMap.get(p.taskId);
      if (!task) return;
      const labels = labelsForTask(task, labelPrefix, p.phase);
      const known = existingByKey.get(materializeKey(projectId, labelPrefix, task.title, prd));
      for (const l of p.action === "create" ? labels : missingFrom(labels, known)) wanted.add(l);
    });
    if (wanted.size > 0) {
      let present: string[] | undefined;
      try {
        present = (await svc.labels.listLabels({ limit: 100 })).map((l) => l.name);
      } catch (e) {
        errors.push({
          title: "Label lookup",
          error: e instanceof Error ? e.message : String(e),
        });
      }
      for (const label of wanted) {
        try {
          // A failed lookup leaves `present` empty: the create's "already exists" answer decides.
          const { created } = await ensureLabel(svc.labels, { name: label }, present ?? []);
          (created ? labelReport.created : labelReport.existing).push(label);
        } catch (e) {
          labelReport.failed.push({ label, error: e instanceof Error ? e.message : String(e) });
        }
      }
    }

    // A re-run finds the issues of a plan by their `labelPrefix` label; an issue written without it
    // would be invisible to the re-run and written again, so none is written while that label is missing.
    const lookupLabelMissing = labelReport.failed.some((f) => f.label === labelPrefix);

    // ── 3. Create (or reuse) milestones, sprints and issues ──────
    const prdSections = prdContent ? extractPRDSections(prdContent) : null;
    const existingMilestones = await svc.milestones.listMilestones("all");
    const existingSprints = await svc.sprints.listSprints("all", projectId);

    const createdMilestones: MaterializeResult["milestones"] = [];
    const createdSprints: MaterializeResult["sprints"] = [];
    const createdIssues: MaterializeResult["issues"] = [];
    const skipped: MaterializeResult["skipped"] = [];
    const repaired: MaterializeResult["repaired"] = [];

    // One step per task written or repaired, then one per task whose blocked-by edges are wired.
    const dependencySteps = [...taskMap.values()].filter((t) =>
      (t.dependencies ?? []).some((d) => d.type !== "related_to")
    ).length;
    const progressTotal = taskMap.size + dependencySteps;
    let progressDone = 0;
    const tick = (message: string) => reportProgress(++progressDone, progressTotal, message);

    for (let phaseIdx = 0; phaseIdx < phases.length; phaseIdx++) {
      const phaseTaskIds = phases[phaseIdx];
      const phaseName = PHASE_NAMES[phaseIdx] || `Phase ${phaseIdx + 1}`;
      const sprintStart = new Date(Date.now() + phaseIdx * 14 * 24 * 60 * 60 * 1000);
      const sprintEnd = new Date(sprintStart.getTime() + 14 * 24 * 60 * 60 * 1000);
      // A sprint's endDate is its last day, inclusive: 14 days from the start end 13 days after it.
      const sprintLastDay = new Date(sprintStart.getTime() + 13 * 24 * 60 * 60 * 1000);

      // Deterministic titles make milestones and sprints reusable across runs.
      const scope = prd ? ` — PRD #${prd}` : "";
      const milestoneTitle = `${phaseName} — ${labelPrefix}${scope}`;
      let milestoneNodeId: string | undefined;
      try {
        // Milestone titles are unique in a repository whatever their state: a closed one of the
        // same title blocks the create (422), so a fresh one takes a numbered title.
        const found = existingMilestones.find(
          (m) =>
            m.status !== "closed" &&
            (m.title === milestoneTitle || m.title.startsWith(`${milestoneTitle} (`))
        );
        let createTitle = milestoneTitle;
        for (let n = 2; existingMilestones.some((m) => m.title === createTitle); n++) {
          createTitle = `${milestoneTitle} (${n})`;
        }
        const milestone =
          found ??
          (await svc.milestones.createMilestone({
            title: createTitle,
            description: `Phase ${phaseIdx + 1}/${phases.length}: ${countOf(phaseTaskIds.length, "task")}. ${phaseIdx > 0 ? "Requires prior phase completion." : "No dependencies — start here."}`,
            dueDate: sprintEnd.toISOString(),
          }));
        milestoneNodeId = milestone.id; // GraphQL createIssue needs the node ID
        createdMilestones.push({
          id: milestone.id,
          number: milestone.number,
          title: milestone.title,
          phase: phaseIdx,
        });
      } catch (e) {
        errors.push({
          title: `Milestone: ${phaseName}`,
          error: e instanceof Error ? e.message : String(e),
        });
      }

      const sprintTitle = `${phaseName} Sprint — ${labelPrefix}${scope}`;
      let sprintId: string | undefined;
      try {
        const today = new Date().toISOString().slice(0, 10);
        const found = existingSprints.find(
          (s) => s.title === sprintTitle && (!s.endDate || s.endDate.slice(0, 10) >= today)
        );
        const sprint =
          found ??
          (await svc.sprints.createSprint({
            title: sprintTitle,
            description: `Sprint for ${phaseName} phase`,
            startDate: sprintStart.toISOString(),
            endDate: sprintLastDay.toISOString(),
            issueIds: [],
            projectId,
          }));
        sprintId = sprint.id;
        createdSprints.push({ id: sprint.id, title: sprint.title, phase: phaseIdx });
      } catch (e) {
        errors.push({
          title: `Sprint: ${phaseName}`,
          error: e instanceof Error ? e.message : String(e),
        });
      }

      const phaseIssueIds: string[] = [];
      // Tasks of this phase an earlier call created: judged after the loop, once their sprint membership is known.
      const phaseExisting: Array<{ title: string; known: KnownIssue; repairs: string[] }> = [];
      for (const taskId of phaseTaskIds) {
        const task = taskMap.get(taskId);
        if (!task) continue;

        const key = materializeKey(projectId, labelPrefix, task.title, prd);
        const existing = existingByKey.get(key);
        if (existing) {
          // An earlier run may have died between creating the issue and wiring it
          // (project item, PRD link): finish that now instead of reporting "skipped".
          const repairs = await this.repairExisting({
            existing,
            title: task.title,
            projectId,
            prd,
            addToProject: args.addToProject !== false,
            milestoneId: milestoneNodeId,
            labels: missingFrom(labelsForTask(task, labelPrefix, phaseIdx), existing).filter(
              (l) => !labelReport.failed.some((f) => f.label === l)
            ),
            errors,
          });
          phaseExisting.push({ title: task.title, known: existing, repairs });
          tick(`task "${task.title}" already exists`);
          continue;
        }

        if (lookupLabelMissing) {
          errors.push({
            title: task.title,
            error: `Not created: the label "${labelPrefix}" is missing and could not be created, and a re-run finds the tasks written so far by that label, so an issue without it would be written twice`,
          });
          tick(`did not create "${task.title}"`);
          continue;
        }

        try {
          const issueBody = this.buildIssueBody({
            task,
            taskMap,
            phaseIdx,
            phaseName,
            phaseCount: phases.length,
            prdSections,
            labelPrefix,
            key,
            prd,
          });

          const labels = labelsForTask(task, labelPrefix, phaseIdx);

          const issue = await svc.issues.createIssue({
            title: task.title,
            description: issueBody,
            labels,
            priority: task.priority,
            milestoneId: milestoneNodeId,
          });
          existingByKey.set(key, {
            id: issue.id,
            number: issue.number,
            labels,
            milestoneId: milestoneNodeId,
          });

          // Add to the project so agents can claim it via checkout_task
          if (args.addToProject !== false) {
            try {
              await svc.linking.addProjectItem({
                projectId,
                contentId: issue.id,
                contentType: "issue",
              });
            } catch (addErr) {
              errors.push({
                title: task.title,
                error: `Issue #${issue.number} created but project-add failed: ${addErr instanceof Error ? addErr.message : String(addErr)}`,
              });
            }
          }

          // The PRD owns its tasks: link the issue as its sub-issue so the PRD lists them.
          if (prd) {
            try {
              await svc.subIssues.addSubIssue(Number(prd), issue.number);
            } catch (linkErr) {
              errors.push({
                title: task.title,
                error: `Issue #${issue.number} created but linking it as a sub-issue of PRD #${prd} failed: ${linkErr instanceof Error ? linkErr.message : String(linkErr)}`,
              });
            }
          }

          phaseIssueIds.push(issue.id);
          createdIssues.push({
            id: issue.id,
            number: issue.number,
            title: issue.title,
            phase: phaseIdx,
            milestone: phaseName,
          });
          tick(`created #${issue.number} ${task.title}`);
        } catch (createErr) {
          errors.push({
            title: task.title,
            error: createErr instanceof Error ? createErr.message : String(createErr),
          });
          tick(`failed to create "${task.title}"`);
        }
      }

      // Issues an earlier call created that are not in this phase's sprint yet join it with the new ones.
      const joining = new Map(phaseIssueIds.map((id): [string, string] => [id, id]));
      const missingFromSprint = new Set<string>();
      if (sprintId && phaseExisting.length > 0) {
        try {
          const { items } = await svc.sprints.getSprintItems(sprintId, projectId);
          const members = new Set(items.map((item) => item.issueId));
          for (const { known } of phaseExisting) {
            if (members.has(known.id)) continue;
            missingFromSprint.add(known.id);
            joining.set(known.id, `#${known.number}`);
          }
        } catch (e) {
          errors.push({
            title: `Sprint membership: ${phaseName}`,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      if (sprintId && joining.size > 0) {
        try {
          const outcome = await svc.sprints.addIssuesToSprint({
            sprintId,
            issueIds: [...joining.keys()],
            projectId,
          });
          for (const f of outcome.failed) {
            missingFromSprint.delete(f.issue);
            errors.push({
              title: `Sprint assignment: ${phaseName}`,
              error: `${joining.get(f.issue) ?? f.issue}: ${f.reason}`,
            });
          }
        } catch (sprintErr) {
          missingFromSprint.clear();
          errors.push({
            title: `Sprint assignment: ${phaseName}`,
            error: sprintErr instanceof Error ? sprintErr.message : String(sprintErr),
          });
        }
      }
      for (const { title, known, repairs } of phaseExisting) {
        if (missingFromSprint.has(known.id)) repairs.push("sprint membership");
        if (repairs.length === 0) {
          skipped.push({ title, issueNumber: known.number });
        } else {
          repaired.push({ title, issueNumber: known.number, repairs });
        }
      }
    }

    // ── 4. Native blocked-by edges ────────────────────────────────
    const dependencies = await this.wireDependencies({
      tasks: taskMap,
      existingByKey,
      projectId,
      labelPrefix,
      prd,
      hasCycles: analysis.cycles.length > 0,
      onTaskWired: (title) => tick(`wired dependencies of "${title}"`),
    });

    return {
      ...base,
      dryRun: false,
      summary: `Created ${countOf(createdIssues.length, "issue")}, repaired ${repaired.length}, reused ${skipped.length} unchanged, across ${countOf(phases.length, "phase")} (${countOf(createdMilestones.length, "milestone")}, ${countOf(createdSprints.length, "sprint")}); ${countOf(dependencies.created.length, "dependency edge")} created, ${dependencies.skipped.length} skipped, ${dependencies.failed.length} failed`,
      milestones: createdMilestones,
      sprints: createdSprints,
      issues: createdIssues,
      skipped,
      repaired,
      dependencies,
      labels: labelReport,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  /**
   * Completes the wiring of an issue an earlier run created: adds it to the
   * project when it is not an item, links it to its PRD when it is not that
   * PRD's sub-issue, and gives it the milestone it has none of and the `labels` it lacks
   * (one issue update, labels added to the ones it carries). What the issue already has is
   * never written. Returns the repairs made (empty when it was complete); sprint membership
   * is the caller's, as it is read once per sprint.
   * A failed check or write is reported in `errors`, never thrown.
   */
  private async repairExisting(p: {
    existing: KnownIssue;
    title: string;
    projectId: string;
    prd?: string;
    addToProject: boolean;
    /** The phase's milestone; `undefined` when it could not be found or created. */
    milestoneId?: string;
    /** Labels the task should carry and the issue lacks. */
    labels: string[];
    errors: Array<{ title: string; error: string }>;
  }): Promise<string[]> {
    const repairs: string[] = [];
    const fail = (what: string, e: unknown) =>
      p.errors.push({
        title: p.title,
        error: `Issue #${p.existing.number} ${what}: ${e instanceof Error ? e.message : String(e)}`,
      });

    if (p.addToProject) {
      try {
        const membership = await this.pms.issues.getIssueProjectMembership(p.existing.id);
        if (!membership.projectIds.includes(p.projectId)) {
          await this.pms.linking.addProjectItem({
            projectId: p.projectId,
            contentId: p.existing.id,
            contentType: "issue",
          });
          repairs.push("project item");
        }
      } catch (e) {
        fail("exists but could not be added to the project", e);
      }
    }

    if (p.prd) {
      try {
        const parent = await this.pms.subIssues.getParentIssue(p.existing.number);
        if (parent?.number !== Number(p.prd)) {
          await this.pms.subIssues.addSubIssue(Number(p.prd), p.existing.number);
          repairs.push("PRD sub-issue link");
        }
      } catch (e) {
        fail(`exists but could not be linked as a sub-issue of PRD #${p.prd}`, e);
      }
    }

    const setMilestone = p.milestoneId !== undefined && !p.existing.milestoneId;
    if (setMilestone || p.labels.length > 0) {
      try {
        await this.pms.issues.updateIssue(p.existing.id, {
          ...(setMilestone ? { milestoneId: p.milestoneId } : {}),
          ...(p.labels.length > 0 ? { labels: [...p.existing.labels, ...p.labels] } : {}),
        });
        if (setMilestone) repairs.push("milestone");
        for (const label of p.labels) repairs.push(`label ${label}`);
      } catch (e) {
        fail("exists but could not be given its milestone and labels", e);
      }
    }
    return repairs;
  }

  /**
   * Records each task's `dependencies` as native "blocked by" edges between
   * the issues. Edges already present are skipped, so a re-run adds nothing.
   * `related_to` is not a blocking relation and creates no edge.
   */
  private async wireDependencies(p: {
    tasks: Map<string, MaterializeTaskInput>;
    existingByKey: Map<string, { id: string; number: number }>;
    projectId: string;
    labelPrefix: string;
    prd?: string;
    hasCycles: boolean;
    /** Called once per task that has blocked-by edges, after they have been processed. */
    onTaskWired: (title: string) => void;
  }): Promise<MaterializeResult["dependencies"]> {
    const report = emptyDependencies();
    const issueOf = (taskId: string) => {
      const t = p.tasks.get(taskId);
      return t
        ? p.existingByKey.get(materializeKey(p.projectId, p.labelPrefix, t.title, p.prd))
        : undefined;
    };

    for (const [taskId, task] of p.tasks) {
      const blocked = issueOf(taskId);
      const edges = (task.dependencies || []).filter((d) => d.type !== "related_to");
      if (edges.length === 0) continue;
      if (!blocked) {
        for (const d of edges) {
          report.failed.push({
            task: task.title,
            blockedBy: d.id,
            error: "the task's issue was not created, so no edge could be written",
          });
        }
        p.onTaskWired(task.title);
        continue;
      }

      let known: Set<number> | undefined;
      for (const d of edges) {
        const blockerTask = p.tasks.get(d.id);
        const blocker = issueOf(d.id);
        if (!blockerTask || !blocker) {
          report.failed.push({
            task: task.title,
            blockedBy: blockerTask?.title ?? d.id,
            error: blockerTask
              ? "the blocking task's issue was not created"
              : `dependency "${d.id}" is not a task in this plan`,
          });
          continue;
        }
        const edge: MaterializedEdge = {
          task: task.title,
          blockedBy: blockerTask.title,
          issueNumber: blocked.number,
          blockedByIssueNumber: blocker.number,
        };
        if (p.hasCycles) {
          report.skipped.push({
            ...edge,
            reason: "circular dependencies: a blocked-by edge inside a cycle can never clear",
          });
          continue;
        }
        try {
          if (!known) {
            known = new Set(
              (await this.pms.issues.listIssueBlockers(blocked.id)).map(
                (e) => e.blockingIssueNumber
              )
            );
          }
          if (known.has(blocker.number)) {
            report.skipped.push({ ...edge, reason: "edge already exists" });
            continue;
          }
          await this.pms.issues.addIssueBlocker(blocked.id, blocker.id);
          known.add(blocker.number);
          report.created.push(edge);
        } catch (e) {
          report.failed.push({
            task: task.title,
            blockedBy: blockerTask.title,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      p.onTaskWired(task.title);
    }
    return report;
  }

  /** Progressive-disclosure issue body: deliverable, context, deps, PRD slice, validation. */
  private buildIssueBody(p: {
    task: MaterializeTaskInput;
    taskMap: Map<string, MaterializeTaskInput>;
    phaseIdx: number;
    phaseName: string;
    phaseCount: number;
    prdSections: Map<string, string> | null;
    labelPrefix: string;
    key: string;
    prd?: string;
  }): string {
    const { task, taskMap, phaseIdx, phaseName, phaseCount, prdSections, labelPrefix, key, prd } =
      p;
    const deps = (task.dependencies || []).map((d) => {
      const depTask = taskMap.get(d.id);
      return depTask
        ? `- [ ] **${depTask.title}** must be complete (${d.type || "blocks"})`
        : `- [ ] ${d.id} (${d.type || "dependency"})`;
    });

    const relevantContext = prdSections
      ? findRelevantPRDSections(task.title, task.description, task.tags || [], prdSections)
      : null;

    const validationCriteria =
      task.acceptanceCriteria && task.acceptanceCriteria.length > 0
        ? task.acceptanceCriteria.map((ac) => `- [ ] ${ac.description}`)
        : [
            "- [ ] Implementation matches the task description",
            "- [ ] Unit/integration tests cover the changed functionality",
            "- [ ] No regressions — existing tests pass",
            "- [ ] Code reviewed and approved",
          ];

    return [
      ...(prd ? [`> Part of PRD #${prd}`, ""] : []),
      "## Deliverable",
      "",
      task.description,
      "",
      "## Implementation Context",
      "",
      "| Property | Value |",
      "|----------|-------|",
      `| **Phase** | ${phaseName} (${phaseIdx + 1}/${phaseCount}) |`,
      `| **Complexity** | ${task.complexity || 5}/10 |`,
      `| **Estimated hours** | ${task.estimatedHours || "TBD"} |`,
      `| **Priority** | ${task.priority || "medium"} |`,
      deps.length > 0 ? ["", "## Dependencies (must complete first)", "", ...deps].join("\n") : "",
      relevantContext
        ? [
            "",
            "## Relevant PRD Context",
            "",
            "<details><summary>Click to expand relevant requirements</summary>",
            "",
            relevantContext,
            "",
            "</details>",
          ].join("\n")
        : "",
      "",
      "## Validation Criteria",
      "",
      ...validationCriteria,
      "",
      "---",
      `*Auto-generated by PM planning — ${labelPrefix}*`,
      markerOf(key),
    ].join("\n");
  }
}

// ── Progressive disclosure helpers ──────────────────────────────

/** Split a PRD into titled sections for targeted extraction. */
function extractPRDSections(prd: string): Map<string, string> {
  const sections = new Map<string, string>();
  const headingRegex = /^#{1,3}\s+(.+)$/gm;
  let lastHeading = "Overview";
  let lastIndex = 0;
  let match: RegExpExecArray | null = headingRegex.exec(prd);

  while (match !== null) {
    if (match.index > lastIndex) {
      sections.set(lastHeading, prd.slice(lastIndex, match.index).trim());
    }
    lastHeading = match[1].trim();
    lastIndex = match.index + match[0].length;
    match = headingRegex.exec(prd);
  }
  if (lastIndex < prd.length) {
    sections.set(lastHeading, prd.slice(lastIndex).trim());
  }
  return sections;
}

/** Find PRD sections relevant to a specific task via keyword overlap. */
function findRelevantPRDSections(
  title: string,
  description: string,
  tags: string[],
  sections: Map<string, string>
): string {
  const taskWords = new Set(
    `${title} ${description} ${tags.join(" ")}`
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 3)
  );

  const scored: Array<[string, string, number]> = [];
  for (const [heading, content] of sections) {
    const sectionWords = `${heading} ${content}`.toLowerCase().split(/\W+/);
    const overlap = sectionWords.filter((w) => taskWords.has(w)).length;
    if (overlap > 0) {
      scored.push([heading, content, overlap]);
    }
  }

  scored.sort((a, b) => b[2] - a[2]);
  // Return top 3 most relevant sections, truncated
  return scored
    .slice(0, 3)
    .map(
      ([heading, content]) =>
        `### ${heading}\n${content.slice(0, 500)}${content.length > 500 ? "..." : ""}`
    )
    .join("\n\n");
}
