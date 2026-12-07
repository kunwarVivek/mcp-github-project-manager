import type { WorkProduct } from "../../domain/agent-orchestration-types";
import { countOf, plural } from "../../domain/text";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../infrastructure/github/repositories/GitHubProjectItemRepository";

/** `unchanged` is capped in the report; the full count is always given. */
const UNCHANGED_REPORT_CAP = 20;
const WORK_PRODUCT_LOOKUP_CONCURRENCY = 5;
/** Board statuses that mean an agent holds the issue. */
const CLAIMED_STATUSES = new Set(["in_progress", "review", "blocked"]);
/** The only board status whose work product is a submission awaiting settlement. */
const REVIEW_STATUS = "review";

export interface ConvergenceError {
  issue?: number;
  step: string;
  message: string;
}

/** The "Fix:" subtask a failing issue was decomposed into. */
export interface FixSubtask {
  number: number;
  nodeId: string;
  /** An open Fix subtask for this parent already existed and was reused. */
  reused?: boolean;
  /** Why the parent could not be marked blocked by the subtask. */
  linkError?: string;
}

/** The side effects `convergeProject` performs; supplied by the caller so the service stays testable. */
export interface ConvergeEffects {
  /** Approve (close) or reject the issue's task through the reviewer lifecycle or its fallback. */
  settle(
    issue: { number: number; title: string },
    outcome: { approved: true; summary: string } | { approved: false; findings: string[] }
  ): Promise<void>;
  /** Create a "Fix:" subtask for the failing tests and return its issue number and node id. */
  createFixSubtask(
    issue: { number: number; title: string; labels: string[] },
    findings: string[]
  ): Promise<FixSubtask>;
  addToProject(projectId: string, nodeId: string): Promise<void>;
}

export interface ConvergeReport {
  dryRun: boolean;
  summary: string;
  approved: Array<{ issue: number; title: string }>;
  rejected: Array<{ issue: number; title: string; findings: string[] }>;
  decomposed: Array<{ parent: number; subtasks: number[] }>;
  /** First {@link UNCHANGED_REPORT_CAP} issues that were left alone. */
  unchanged: Array<{ issue: number; title: string; reason: string }>;
  unchangedCount: number;
  /** Every step that failed; a failed step is never counted as done. */
  errors: ConvergenceError[];
}

export interface ConvergenceIteration {
  done: boolean;
  reason?: string;
  iteration: number;
  maxIterations: number;
  summary?: string;
  closedCount?: number;
  progress?: {
    total: number;
    closed: number;
    open: number;
    /** Open, unclaimed, no work product: ready for smart_assign. */
    unclaimed: number;
    /** Open and claimed by an agent, no work product yet. */
    inProgress: number;
    withWorkProduct: number;
    passing: number;
    failing: number;
    /** Open issues whose work products could not be read. */
    unknown: number;
  };
  nextActions?: string[];
  errors?: ConvergenceError[];
  hint?: string;
}

/** Validation findings for the latest work product; empty means it is ready to approve. */
export function validateWorkProduct(product: WorkProduct): string[] {
  const findings: string[] = [];
  if (product.filesChanged.length === 0) findings.push("No files changed");
  if (!product.testResults) findings.push("No test results");
  else {
    if (product.testResults.passed === 0) findings.push("Zero tests passing");
    if (product.testResults.failed > 0)
      findings.push(`${countOf(product.testResults.failed, "test")} failing`);
  }
  return findings;
}

function isClaimed(issue: ProjectIssueItem): boolean {
  return Boolean(issue.claimedBy) || CLAIMED_STATUSES.has(issue.agentStatus ?? "");
}

/** Whether the issue's latest work product is a submission awaiting settlement (board status `review`). */
function isInReview(issue: ProjectIssueItem): boolean {
  return issue.agentStatus === REVIEW_STATUS;
}

/**
 * Drives a project toward done: reports where each open issue stands
 * (`planIteration`) and settles issues that carry a work product
 * (`convergeProject`). Reads every board item (paginated) and never reports
 * claimed work as unassigned.
 */
export class ProjectConvergenceService {
  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly workProducts: Pick<WorkProductStore, "listForIssue">
  ) {}

  private async openIssues(projectId: string) {
    const items = await this.factory.createProjectItemRepository().listAllIssueItems(projectId);
    return { items, open: items.filter((i) => i.state === "OPEN") };
  }

  /** Latest work product per open issue, with bounded concurrency; a failed read is recorded, not hidden. */
  private async latestProducts(
    issues: ProjectIssueItem[],
    errors: ConvergenceError[]
  ): Promise<Map<number, WorkProduct | null | "error">> {
    const result = new Map<number, WorkProduct | null | "error">();
    let next = 0;
    const worker = async () => {
      while (next < issues.length) {
        const issue = issues[next++];
        try {
          const products = await this.workProducts.listForIssue(issue.number);
          result.set(issue.number, products.length > 0 ? products[products.length - 1] : null);
        } catch (error) {
          result.set(issue.number, "error");
          errors.push({
            issue: issue.number,
            step: "list_work_products",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(WORK_PRODUCT_LOOKUP_CONCURRENCY, issues.length) }, worker)
    );
    return result;
  }

  /** One `converge_until_done` iteration: classify open issues by claim state and work product. */
  async planIteration(
    projectId: string,
    iteration: number,
    maxIterations: number
  ): Promise<ConvergenceIteration> {
    const { items, open } = await this.openIssues(projectId);
    const closed = items.filter((i) => i.state === "CLOSED");
    if (open.length === 0) {
      return {
        done: true,
        reason: "All issues closed",
        iteration,
        maxIterations,
        summary: `Project complete: ${countOf(closed.length, "issue")} closed in ${countOf(iteration, "iteration")}`,
        closedCount: closed.length,
      };
    }

    const errors: ConvergenceError[] = [];
    const latest = await this.latestProducts(open, errors);
    let unclaimed = 0;
    let inProgress = 0;
    let passing = 0;
    let failing = 0;
    let unknown = 0;
    for (const issue of open) {
      const product = latest.get(issue.number);
      if (product === "error" || product === undefined) unknown++;
      else if (product === null || !isInReview(issue)) {
        // A product on an issue that is not in review is a leftover (rework in progress, or
        // released after a rejection): it is not a submission to settle.
        if (isClaimed(issue)) inProgress++;
        else unclaimed++;
      } else if ((product.testResults?.failed ?? 0) > 0) failing++;
      else passing++;
    }

    const nextActions: string[] = [];
    if (passing > 0)
      nextActions.push(`Run converge_project to auto-approve ${countOf(passing, "passing issue")}`);
    if (failing > 0) {
      nextActions.push(
        `Run converge_project to auto-reject ${countOf(failing, "failing issue")} and decompose fix subtasks`
      );
    }
    if (unclaimed > 0) {
      nextActions.push(
        `Run smart_assign to assign ${countOf(unclaimed, "unclaimed issue")} to idle agents`
      );
    }
    if (nextActions.length === 0) {
      nextActions.push(
        inProgress > 0
          ? `${countOf(inProgress, "issue")} ${plural(inProgress, "is", "are")} claimed and in progress — wait for agents to submit work products`
          : "Nothing actionable — see errors for issues that could not be read"
      );
    }

    return {
      done: false,
      iteration,
      maxIterations,
      progress: {
        total: items.length,
        closed: closed.length,
        open: open.length,
        unclaimed,
        inProgress,
        withWorkProduct: passing + failing,
        passing,
        failing,
        unknown,
      },
      nextActions,
      errors,
      hint: `Call converge_until_done again with iteration=${iteration + 1} after executing the suggested actions`,
    };
  }

  /**
   * Settle every open issue that has a work product: approve the passing,
   * reject the failing (with a fix subtask when tests fail). `dryRun` reports
   * the same decisions and writes nothing.
   */
  async convergeProject(
    params: { projectId: string; dryRun?: boolean },
    effects: ConvergeEffects
  ): Promise<ConvergeReport> {
    const dryRun = params.dryRun === true;
    const { open } = await this.openIssues(params.projectId);
    const errors: ConvergenceError[] = [];
    const latest = await this.latestProducts(open, errors);

    const approved: ConvergeReport["approved"] = [];
    const rejected: ConvergeReport["rejected"] = [];
    const decomposed: ConvergeReport["decomposed"] = [];
    const unchangedAll: ConvergeReport["unchanged"] = [];
    const fail = (issue: number, step: string, error: unknown) =>
      errors.push({ issue, step, message: error instanceof Error ? error.message : String(error) });

    for (const issue of open) {
      const product = latest.get(issue.number);
      if (product === "error" || product === undefined) {
        unchangedAll.push({
          issue: issue.number,
          title: issue.title,
          reason: "Work product unreadable",
        });
        continue;
      }
      if (product === null) {
        unchangedAll.push({
          issue: issue.number,
          title: issue.title,
          reason: isClaimed(issue)
            ? "In progress — no work product yet"
            : "Unclaimed — no work product yet",
        });
        continue;
      }

      // Only an issue in review has a submission to settle; an in-progress rework still
      // carries its old (possibly passing) product, which must not close or reject it.
      if (!isInReview(issue)) {
        unchangedAll.push({
          issue: issue.number,
          title: issue.title,
          reason: `Status is ${issue.agentStatus ?? "not set"}, not review — its latest work product predates the current work`,
        });
        continue;
      }

      const findings = validateWorkProduct(product);
      if (findings.length === 0) {
        try {
          if (!dryRun) {
            await effects.settle(
              { number: issue.number, title: issue.title },
              {
                approved: true,
                summary: "Auto-approved by convergence loop: all validation checks passed.",
              }
            );
          }
          approved.push({ issue: issue.number, title: issue.title });
        } catch (error) {
          fail(issue.number, "approve", error);
        }
        continue;
      }

      try {
        if (!dryRun) {
          await effects.settle(
            { number: issue.number, title: issue.title },
            { approved: false, findings }
          );
        }
        rejected.push({ issue: issue.number, title: issue.title, findings });
      } catch (error) {
        fail(issue.number, "reject", error);
        continue;
      }

      if (!findings.some((f) => f.includes("failing"))) continue;
      if (dryRun) {
        decomposed.push({ parent: issue.number, subtasks: [] });
        continue;
      }
      let created: FixSubtask;
      try {
        created = await effects.createFixSubtask(
          { number: issue.number, title: issue.title, labels: issue.labels },
          findings
        );
      } catch (error) {
        fail(issue.number, "decompose", error);
        continue;
      }
      decomposed.push({ parent: issue.number, subtasks: [created.number] });
      if (created.linkError !== undefined) {
        fail(issue.number, "link_fix_subtask_blocker", created.linkError);
      }
      // A reused Fix subtask is already on the board.
      if (created.reused) continue;
      try {
        await effects.addToProject(params.projectId, created.nodeId);
      } catch (error) {
        fail(issue.number, "add_fix_subtask_to_project", error);
      }
    }

    const verb = dryRun ? "Would converge" : "Convergence";
    return {
      dryRun,
      summary: `${verb}: ${approved.length} approved, ${rejected.length} rejected, ${decomposed.length} decomposed${errors.length > 0 ? `, ${countOf(errors.length, "error")}` : ""}`,
      approved,
      rejected,
      decomposed,
      unchanged: unchangedAll.slice(0, UNCHANGED_REPORT_CAP),
      unchangedCount: unchangedAll.length,
      errors,
    };
  }
}
