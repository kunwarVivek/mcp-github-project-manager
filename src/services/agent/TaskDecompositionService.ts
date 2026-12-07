import type { ActionFailure } from "../../domain/contract";
import { countOf } from "../../domain/text";

export interface SubtaskDefinition {
  title: string;
  description: string;
  acceptanceCriteria?: string;
}

/** The writes a decomposition performs; supplied by the caller so the service stays testable. */
export interface DecomposeEffects {
  getParent(issueNumber: number): Promise<{ title: string; labels: string[] }>;
  createSubIssue(input: {
    title: string;
    body: string;
    labels: string[];
  }): Promise<{ number: number; title: string; nodeId: string }>;
  /** Link `subIssueNumber` as a native GitHub sub-issue of `parentIssueNumber`. */
  linkSubIssue(parentIssueNumber: number, subIssueNumber: number): Promise<void>;
  addToProject(projectId: string, nodeId: string): Promise<void>;
  commentOnParent(issueNumber: number, body: string): Promise<void>;
}

export interface CreatedSubtask {
  number: number;
  title: string;
  linkedAsSubIssue: boolean;
  addedToProject: boolean;
}

export interface DecompositionResult {
  parentIssue: number;
  dryRun: boolean;
  /** On a dry run: the titles that would be created. */
  planned: string[];
  created: CreatedSubtask[];
  /** One entry per step that failed; a failed step is never counted as done. */
  failures: ActionFailure[];
  summary: string;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Splits a task into sub-issues: each is created with a back-reference to the
 * parent, linked through GitHub's native sub-issue relationship and added to the
 * project. Subtasks are independent: one failing to be created does not stop the
 * others, and every failed write (creation, link, project add, parent comment) is
 * returned as a per-target failure instead of being swallowed.
 */
export class TaskDecompositionService {
  constructor(
    private readonly effects: DecomposeEffects,
    private readonly now: () => Date = () => new Date()
  ) {}

  async decompose(input: {
    parentIssue: number;
    projectId?: string;
    subtasks: SubtaskDefinition[];
    dryRun?: boolean;
  }): Promise<DecompositionResult> {
    const { parentIssue, projectId, subtasks } = input;
    const dryRun = input.dryRun === true;
    const parent = await this.effects.getParent(parentIssue);

    if (dryRun) {
      return {
        parentIssue,
        dryRun,
        planned: subtasks.map((s) => s.title),
        created: [],
        failures: [],
        summary: `Dry run: would decompose #${parentIssue} into ${countOf(subtasks.length, "subtask")}`,
      };
    }

    const created: CreatedSubtask[] = [];
    const failures: ActionFailure[] = [];
    for (const sub of subtasks) {
      let issue: { number: number; title: string; nodeId: string };
      try {
        issue = await this.effects.createSubIssue({
          title: sub.title,
          body: subtaskBody(parentIssue, parent.title, sub),
          labels: parent.labels,
        });
      } catch (error) {
        failures.push({ target: sub.title, reason: `issue not created: ${reasonOf(error)}` });
        continue;
      }

      const entry: CreatedSubtask = {
        number: issue.number,
        title: issue.title,
        linkedAsSubIssue: false,
        addedToProject: projectId === undefined,
      };
      try {
        await this.effects.linkSubIssue(parentIssue, issue.number);
        entry.linkedAsSubIssue = true;
      } catch (error) {
        failures.push({
          target: `#${issue.number}`,
          reason: `created but not linked as a sub-issue of #${parentIssue}: ${reasonOf(error)}`,
        });
      }
      if (projectId !== undefined) {
        try {
          await this.effects.addToProject(projectId, issue.nodeId);
          entry.addedToProject = true;
        } catch (error) {
          failures.push({
            target: `#${issue.number}`,
            reason: `created but not added to project ${projectId}: ${reasonOf(error)}`,
          });
        }
      }
      created.push(entry);
    }

    if (created.length > 0) {
      const list = created.map((s) => `- #${s.number} ${s.title}`).join("\n");
      try {
        await this.effects.commentOnParent(
          parentIssue,
          `## Task Decomposed by PM\n\nThis task has been split into ${countOf(created.length, "subtask")} after review rejection:\n\n${list}\n\n**Decomposed at:** ${this.now().toISOString()}`
        );
      } catch (error) {
        failures.push({
          target: `#${parentIssue}`,
          reason: `subtasks created but the parent comment failed: ${reasonOf(error)}`,
        });
      }
    }

    return {
      parentIssue,
      dryRun,
      planned: [],
      created,
      failures,
      summary:
        created.length > 0
          ? `Decomposed #${parentIssue} into ${countOf(created.length, "subtask")}: ${created.map((s) => `#${s.number}`).join(", ")}`
          : `Decomposed nothing: no subtask of #${parentIssue} could be created`,
    };
  }
}

function subtaskBody(parentIssue: number, parentTitle: string, sub: SubtaskDefinition): string {
  return [
    sub.description,
    "",
    `**Parent task:** #${parentIssue} — ${parentTitle}`,
    "",
    sub.acceptanceCriteria ? `### Acceptance Criteria\n\n- [ ] ${sub.acceptanceCriteria}` : "",
    "",
    "---",
    `*Decomposed from #${parentIssue} by PM after review rejection.*`,
  ].join("\n");
}
