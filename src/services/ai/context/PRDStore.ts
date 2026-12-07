import type { PRDDocument } from "../../../domain/ai-types";
import type { Issue } from "../../../domain/types";
import type { ProjectManagementService } from "../../ProjectManagementService";

/** The label that makes a GitHub issue a PRD. */
export const PRD_LABEL = "prd";
const PRD_LABEL_COLOR = "5319e7";
const PRD_LABEL_DESCRIPTION =
  "Product requirements document (managed by mcp-github-project-manager)";
const PRD_TITLE_PREFIX = "PRD: ";
/** GitHub rejects issue bodies above 65,536 characters; stay clear of the edge. */
export const MAX_PRD_BODY_CHARS = 60_000;

export type PRDStoreErrorCode =
  | "INVALID_PRD_REFERENCE"
  | "PRD_NOT_FOUND"
  | "NOT_A_PRD"
  | "PRD_TOO_LARGE";

export class PRDStoreError extends Error {
  constructor(
    readonly code: PRDStoreErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PRDStoreError";
  }
}

export interface StoredPRD {
  /** Canonical PRD id: the GitHub issue number as a digit string (`"42"`). */
  issueNumber: string;
  url: string;
  title: string;
  /** The PRD, as markdown (the issue body). */
  markdown: string;
  state: "open" | "closed";
  updatedAt: string;
}

export type StoredPRDSummary = Omit<StoredPRD, "markdown">;

type PRDStoreServices = Pick<ProjectManagementService, "issues" | "labels">;

/**
 * Render a structured PRD as the markdown that becomes the issue body. Every
 * section the model produced is kept, so reading the issue back loses nothing a
 * downstream action (`parse_prd`, `enhance_prd`, task generation) needs.
 */
export function prdToMarkdown(prd: PRDDocument): string {
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
  const out: string[] = [`<!-- mcp-gpm:prd id=${prd.id} version=${prd.version} -->`];
  out.push(`# ${prd.title}`, `**Version:** ${prd.version} · **Author:** ${prd.author}`);
  if (prd.overview) out.push("## Overview", prd.overview);
  if (prd.objectives.length) out.push("## Objectives", list(prd.objectives));
  const scope = prd.scope;
  if (scope) {
    out.push("## Scope");
    if (scope.inScope.length) out.push("### In scope", list(scope.inScope));
    if (scope.outOfScope.length) out.push("### Out of scope", list(scope.outOfScope));
    if (scope.assumptions.length) out.push("### Assumptions", list(scope.assumptions));
    if (scope.constraints.length) out.push("### Constraints", list(scope.constraints));
  }
  if (prd.targetUsers.length) {
    out.push(
      "## Target users",
      prd.targetUsers
        .map(
          (u) =>
            `- **${u.name}** (${u.technicalLevel}): ${u.description}` +
            (u.goals.length ? `\n  - Goals: ${u.goals.join("; ")}` : "") +
            (u.painPoints.length ? `\n  - Pain points: ${u.painPoints.join("; ")}` : "")
        )
        .join("\n")
    );
  }
  if (prd.userJourney) out.push("## User journey", prd.userJourney);
  if (prd.features.length) {
    out.push("## Features");
    for (const f of prd.features) {
      out.push(
        `### ${f.title} (${f.priority}, complexity: ${f.estimatedComplexity})`,
        f.description
      );
      if (f.userStories.length) out.push("**User stories**", list(f.userStories));
      if (f.acceptanceCriteria.length)
        out.push("**Acceptance criteria**", list(f.acceptanceCriteria));
      if (f.dependencies.length) out.push(`**Depends on:** ${f.dependencies.join(", ")}`);
    }
  }
  if (prd.technicalRequirements.length) {
    out.push(
      "## Technical requirements",
      prd.technicalRequirements
        .map((t) => `- [${t.category}, ${t.priority}] ${t.requirement} — ${t.rationale}`)
        .join("\n")
    );
  }
  if (prd.timeline) out.push("## Timeline", prd.timeline);
  if (prd.milestones.length) out.push("## Milestones", list(prd.milestones));
  if (prd.successMetrics.length) out.push("## Success metrics", list(prd.successMetrics));
  if (prd.stakeholders.length) out.push("## Stakeholders", list(prd.stakeholders));
  return `${out.join("\n\n")}\n`;
}

/**
 * Durable PRD storage: a PRD is a GitHub issue labelled `prd` whose body is the
 * PRD markdown. Reads and writes go through IssueService, so the PRD lives in the
 * repository (visible, diffable, linkable) and later actions can refer to it by
 * issue number instead of pasting the document again.
 */
export class PRDStore {
  private labelEnsured = false;

  constructor(private readonly services: PRDStoreServices) {}

  /**
   * Parse a PRD reference. The canonical id is a GitHub issue number as a digit
   * string; anything else (`"issue-42"`, `"#42"`, `"42a"`) is rejected, never
   * normalized.
   */
  static parseReference(reference: string | number): string {
    const text = typeof reference === "number" ? String(reference) : reference;
    if (!/^[1-9]\d*$/.test(text)) {
      throw new PRDStoreError(
        "INVALID_PRD_REFERENCE",
        `Invalid PRD reference ${JSON.stringify(reference)}: expected a GitHub issue number as a digit string such as "42"`
      );
    }
    return text;
  }

  async create(input: { title: string; markdown: string }): Promise<StoredPRD> {
    this.assertSize(input.markdown);
    await this.ensureLabel();
    const issue = await this.services.issues.createIssue({
      title: PRDStore.issueTitle(input.title),
      description: input.markdown,
      labels: [PRD_LABEL],
    });
    return this.toStored(issue);
  }

  createFromDocument(prd: PRDDocument): Promise<StoredPRD> {
    return this.create({ title: prd.title, markdown: prdToMarkdown(prd) });
  }

  async read(reference: string | number): Promise<StoredPRD> {
    const number = PRDStore.parseReference(reference);
    const issue = await this.services.issues.getIssue(number);
    if (!issue) {
      throw new PRDStoreError("PRD_NOT_FOUND", `No issue #${number} exists in this repository`);
    }
    if (!issue.labels.includes(PRD_LABEL)) {
      throw new PRDStoreError(
        "NOT_A_PRD",
        `Issue #${number} is not a PRD: it does not carry the "${PRD_LABEL}" label`
      );
    }
    return this.toStored(issue);
  }

  /** Replace the PRD body (and optionally the title). The issue must already be a PRD. */
  async update(
    reference: string | number,
    changes: { markdown: string; title?: string }
  ): Promise<StoredPRD> {
    this.assertSize(changes.markdown);
    const current = await this.read(reference);
    const issue = await this.services.issues.updateIssue(current.issueNumber, {
      description: changes.markdown,
      ...(changes.title ? { title: PRDStore.issueTitle(changes.title) } : {}),
    });
    return this.toStored(issue);
  }

  /** PRDs of the repository, newest first, without bodies. */
  async list(options: { status?: "open" | "all"; limit?: number } = {}): Promise<{
    items: StoredPRDSummary[];
    total: number;
    truncated: boolean;
  }> {
    const page = await this.services.issues.listIssuesPage({
      status: options.status ?? "open",
      labels: [PRD_LABEL],
      limit: options.limit ?? 30,
    });
    return {
      items: page.issues.map((issue) => {
        const { markdown: _body, ...summary } = this.toStored(issue);
        return summary;
      }),
      total: page.totalCount,
      truncated: page.truncated,
    };
  }

  private static issueTitle(title: string): string {
    return /^prd\b/i.test(title) ? title : `${PRD_TITLE_PREFIX}${title}`;
  }

  private assertSize(markdown: string): void {
    if (markdown.length > MAX_PRD_BODY_CHARS) {
      throw new PRDStoreError(
        "PRD_TOO_LARGE",
        `PRD is ${markdown.length} characters; a GitHub issue body holds at most ${MAX_PRD_BODY_CHARS} here. Split the PRD or trim it`
      );
    }
  }

  /**
   * Issue creation resolves label NAMES to ids and silently skips unknown ones,
   * so the `prd` label must exist first or the PRD would be created unlabelled
   * and never be found again.
   */
  private async ensureLabel(): Promise<void> {
    if (this.labelEnsured) return;
    const labels = await this.services.labels.listLabels({ limit: 100 });
    if (!labels.some((l) => l.name === PRD_LABEL)) {
      try {
        await this.services.labels.createLabel({
          name: PRD_LABEL,
          color: PRD_LABEL_COLOR,
          description: PRD_LABEL_DESCRIPTION,
        });
      } catch (error) {
        // Beyond the first 100 labels the listing cannot prove absence; an
        // "already exists" answer means the label is there after all.
        const message = error instanceof Error ? error.message : String(error);
        if (!/already[_ ]exists/i.test(message)) throw error;
      }
    }
    this.labelEnsured = true;
  }

  private toStored(issue: Issue): StoredPRD {
    return {
      issueNumber: String(issue.number),
      url: issue.url,
      title: issue.title,
      markdown: issue.description,
      state: ["closed", "completed", "archived"].includes(String(issue.status)) ? "closed" : "open",
      updatedAt: issue.updatedAt,
    };
  }
}
