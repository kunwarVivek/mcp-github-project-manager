import type {
  CommentPage,
  IssueCommentPageReader,
  ReworkIssueRef,
} from "../../domain/insights/rework";
import { parseRepoRef } from "../../domain/repo-ref";
import type { GitHubRepositoryFactory } from "./GitHubRepositoryFactory";

const COMMENTS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $first: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        comments(first: $first, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { body }
        }
      }
    }
  }
`;

interface CommentsResponse {
  repository: {
    issue: {
      comments: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ body?: string } | null>;
      };
    } | null;
  };
}

/** Reads an issue's comments one page at a time (GraphQL). */
export class IssueCommentScanReader implements IssueCommentPageReader {
  constructor(private readonly factory: GitHubRepositoryFactory) {}

  async readPage(
    issue: ReworkIssueRef,
    after: string | null,
    pageSize: number
  ): Promise<CommentPage | undefined> {
    const ref = issue.repository ? parseRepoRef(issue.repository) : this.factory.getConfig();
    if (!ref) return undefined;
    const { owner, repo } = ref;
    const page = await this.factory.graphql<CommentsResponse>(COMMENTS_QUERY, {
      owner,
      repo,
      number: issue.number,
      first: pageSize,
      after,
    });
    const comments = page.repository.issue?.comments;
    if (!comments) return undefined;
    return {
      bodies: comments.nodes.flatMap((c) => (c?.body === undefined ? [] : [c.body])),
      hasNextPage: comments.pageInfo.hasNextPage,
      endCursor: comments.pageInfo.endCursor,
    };
  }
}
