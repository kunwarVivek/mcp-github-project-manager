/**
 * Which open issues are work an agent can be handed.
 *
 * An epic or a PRD is a container: its sub-issues are the work. Offering the
 * container to checkout, smart_assign or the "ready work" counts hands an agent
 * something it cannot finish, and hides the tasks inside it.
 */

/** Native issue types (`Issue.issueType`) that only group other work. */
const CONTAINER_TYPES: Record<string, true> = { epic: true, prd: true };

/** The label that marks a PRD (by design: a PRD is an issue carrying it). */
const PRD_LABEL = "prd";

/** What container detection needs to know about an issue. */
export interface WorkContainerSubject {
  /** Label names. */
  labels: readonly string[];
  /** Native issue type name, when the issue was read with it. */
  issueType?: string | null;
  /** Sub-issues that are still open, when the issue was read with its summary. */
  openSubIssues?: number;
}

/** Whether the issue is a container (epic/PRD by native type, a PRD by its label, or it still has open sub-issues) rather than a claimable task. */
export function isWorkContainer(issue: WorkContainerSubject): boolean {
  if ((issue.openSubIssues ?? 0) > 0) return true;
  if (issue.issueType && Object.hasOwn(CONTAINER_TYPES, issue.issueType.toLowerCase())) return true;
  return issue.labels.some((label) => label.toLowerCase() === PRD_LABEL);
}
