import type { CommentPage, IssueCommentPageReader } from "../../domain/insights/rework";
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
    issueNumber: number,
    after: string | null,
    pageSize: number
  ): Promise<CommentPage | undefined> {
    const { owner, repo } = this.factory.getConfig();
    const page = await this.factory.graphql<CommentsResponse>(COMMENTS_QUERY, {
      owner,
      repo,
      number: issueNumber,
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
