import type { ContentRef, ContentRefResolver } from "./GitHubWebhookHandler";

const CONTENT_QUERY = `
  query WebhookContentRef($id: ID!) {
    node(id: $id) {
      __typename
      ... on Issue { number repository { nameWithOwner } }
      ... on PullRequest { number repository { nameWithOwner } }
    }
  }
`;

interface ContentNode {
  node: {
    __typename?: string;
    number?: number;
    repository?: { nameWithOwner?: string };
  } | null;
}

/**
 * Resolves a Projects v2 `content_node_id` to `owner/repo#N` with one GraphQL read,
 * memoized (bounded FIFO) because one board edit fires several webhooks for the same
 * item. Draft issues and unknown nodes resolve to `undefined`; a failed read is
 * thrown to the handler (which falls back to the node id) and is not cached.
 */
export function createContentRefResolver(
  graphql: <T>(query: string, variables?: Record<string, unknown>) => Promise<T>,
  maxEntries = 500
): ContentRefResolver {
  const cache = new Map<string, ContentRef | undefined>();
  return async (nodeId) => {
    if (cache.has(nodeId)) return cache.get(nodeId);
    const { node } = await graphql<ContentNode>(CONTENT_QUERY, { id: nodeId });
    const repo = node?.repository?.nameWithOwner;
    const ref: ContentRef | undefined =
      node && typeof node.number === "number" && repo
        ? {
            repo,
            number: node.number,
            kind: node.__typename === "PullRequest" ? "pull_request" : "issue",
          }
        : undefined;
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(nodeId, ref);
    return ref;
  };
}
