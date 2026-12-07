import type { TestResults, WorkProduct } from "../../domain/agent-orchestration-types";
import { countOf } from "../../domain/text";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";

/** Checklist items under an "Acceptance Criteria" heading of an issue body. */
export function extractAcceptanceCriteria(body: string): string[] {
  const criteria: string[] = [];
  let inCriteria = false;
  for (const line of body.split("\n")) {
    if (/acceptance\s*criteria/i.test(line)) {
      inCriteria = true;
      continue;
    }
    if (!inCriteria) continue;
    if (/^\s*[-*]/.test(line)) criteria.push(line.replace(/^\s*[-*]\s*\[.?\]\s*/, "").trim());
    else if (/^#/.test(line)) inCriteria = false;
  }
  return criteria;
}

export type ValidationRecommendation = "approve" | "reject" | "needs_work";

export interface WorkValidation {
  valid: boolean;
  findings: string[];
  recommendation: ValidationRecommendation;
  /** The work product judged (the newest one); absent when none was submitted. */
  workProduct?: {
    id: string;
    agentId: string;
    files: string[];
    tests?: TestResults;
    branch?: string;
    summary: string;
  };
  acceptanceCriteria: string[];
}

export interface HandoffContext {
  issue: { number: number; title: string; body?: string; labels: string[] };
  acceptanceCriteria: string[];
  isSubtask: boolean;
  parentContext: {
    issueNumber: number;
    title: string;
    body?: string;
    state: string;
    priorWorkProduct: {
      files: string[];
      tests?: TestResults;
      branch?: string;
      summary: string;
    } | null;
    rejectionFeedback: string | null;
  } | null;
  /** Newest rejection feedback on this task's own issue (rework context). */
  reworkFeedback: { body: string; rejectedAt: string } | null;
}

/** Characters of an issue body carried into a context payload. */
const BODY_EXCERPT = 2000;

/**
 * Reviews and hands over work: judges the newest work product of a task against
 * simple quality rules, and assembles the context a (sub)agent needs to continue
 * a task — scope, acceptance criteria, the parent's prior work and any rejection feedback.
 */
export class WorkValidationService {
  constructor(
    private readonly factory: Pick<GitHubRepositoryFactory, "getOctokit" | "getConfig">,
    private readonly workProducts: Pick<WorkProductStore, "listForIssue">,
    private readonly reworkFeedback: (
      issueNumber: number
    ) => Promise<{ body: string; rejectedAt: string } | undefined>
  ) {}

  async validate(issueNumber: number): Promise<WorkValidation> {
    const products = await this.workProducts.listForIssue(issueNumber);
    if (products.length === 0) {
      return {
        valid: false,
        findings: ["No work product submitted for this task"],
        recommendation: "reject",
        acceptanceCriteria: [],
      };
    }
    const latest = products[products.length - 1];

    const { owner, repo } = this.factory.getConfig();
    const { data: issue } = await this.factory.getOctokit().rest.issues.get({
      owner,
      repo,
      issue_number: issueNumber,
    });

    const findings = findingsOf(latest);
    const valid = findings.length === 0;
    return {
      valid,
      findings,
      recommendation: valid
        ? "approve"
        : (latest.testResults?.failed ?? 0) > 0
          ? "reject"
          : "needs_work",
      workProduct: {
        id: latest.id,
        agentId: latest.agentId,
        files: latest.filesChanged,
        tests: latest.testResults,
        branch: latest.branch,
        summary: latest.summary,
      },
      acceptanceCriteria: extractAcceptanceCriteria(issue.body ?? ""),
    };
  }

  async handoffContext(issueNumber: number): Promise<HandoffContext> {
    const { owner, repo } = this.factory.getConfig();
    const octokit = this.factory.getOctokit();
    const { data: issue } = await octokit.rest.issues.get({
      owner,
      repo,
      issue_number: issueNumber,
    });

    // A subtask names its parent in the body ("**Parent task:** #N").
    let parentContext: HandoffContext["parentContext"] = null;
    const parentMatch = issue.body?.match(/\*\*Parent task:\*\*\s*#(\d+)/);
    if (parentMatch) {
      const parentNumber = Number.parseInt(parentMatch[1], 10);
      const { data: parent } = await octokit.rest.issues.get({
        owner,
        repo,
        issue_number: parentNumber,
      });
      const parentProducts = await this.workProducts.listForIssue(parentNumber);
      const prior = parentProducts.length > 0 ? parentProducts[parentProducts.length - 1] : null;
      parentContext = {
        issueNumber: parentNumber,
        title: parent.title,
        body: parent.body?.slice(0, BODY_EXCERPT),
        state: parent.state,
        priorWorkProduct: prior
          ? {
              files: prior.filesChanged,
              tests: prior.testResults,
              branch: prior.branch,
              summary: prior.summary,
            }
          : null,
        rejectionFeedback: (await this.reworkFeedback(parentNumber))?.body ?? null,
      };
    }

    return {
      issue: {
        number: issue.number,
        title: issue.title,
        body: issue.body?.slice(0, BODY_EXCERPT),
        labels: issue.labels
          .map((l) => (typeof l === "string" ? l : l.name))
          .filter((l): l is string => Boolean(l)),
      },
      acceptanceCriteria: extractAcceptanceCriteria(issue.body ?? ""),
      isSubtask: parentContext !== null,
      parentContext,
      reworkFeedback: (await this.reworkFeedback(issueNumber)) ?? null,
    };
  }
}

function findingsOf(product: WorkProduct): string[] {
  const findings: string[] = [];
  if (product.filesChanged.length === 0) findings.push("No files changed in work product");
  if (!product.testResults) {
    findings.push("No test results attached");
  } else {
    if (product.testResults.passed === 0) findings.push("Zero tests passing");
    if (product.testResults.failed > 0)
      findings.push(`${countOf(product.testResults.failed, "test")} failing`);
  }
  if (!product.summary || product.summary.length < 10) {
    findings.push("Work product summary is too brief");
  }
  return findings;
}
