/** Heading the platform writes on an issue when a reviewer rejects work; one comment per rejection. */
export const REJECTION_MARKER = "## Agent Work Rejected";

/** One page of an issue's comments, oldest first. */
export interface CommentPage {
  bodies: string[];
  hasNextPage: boolean;
  endCursor: string | null;
}

/** An issue to scan: `repository` is its `owner/name`; undefined = the configured repository. */
export interface ReworkIssueRef {
  repository?: string;
  number: number;
}

/** Identity of an issue across allow-listed repositories (numbers alone collide). */
export function reworkKey(issue: ReworkIssueRef): string {
  return `${(issue.repository ?? "").toLowerCase()}#${issue.number}`;
}

/** Port: reads an issue's comments page by page (`undefined` = the issue does not exist). */
export interface IssueCommentPageReader {
  readPage(
    issue: ReworkIssueRef,
    after: string | null,
    pageSize: number
  ): Promise<CommentPage | undefined>;
}
