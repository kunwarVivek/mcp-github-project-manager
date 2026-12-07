/**
 * Like {@link route}, for list actions backed by a cursor: the optional
 * `cursor` input is the `after` cursor of the underlying page, and a page
 * with more results answers with `nextCursor` (additive to `pageInfo`).
 */
export async function routePaged<TArgs, TResult>(
  executor: (args: TArgs) => Promise<TResult>,
  args: { cursor?: string; after?: string }
): Promise<unknown> {
  const { cursor, ...rest } = args;
  const pageArgs =
    cursor !== undefined && rest.after === undefined ? { ...rest, after: cursor } : rest;
  const result: unknown = await route(executor, pageArgs);
  if (!result || typeof result !== "object" || !("pageInfo" in result)) return result;
  const pageInfo = result.pageInfo;
  if (!pageInfo || typeof pageInfo !== "object") return result;
  const hasNextPage = "hasNextPage" in pageInfo && pageInfo.hasNextPage === true;
  const endCursor =
    "endCursor" in pageInfo && typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
  return { ...result, nextCursor: hasNextPage ? endCursor : null };
}

/**
 * Routes compound args to a granular executor function. The action
 * discriminator guarantees structural compatibility; argument validation is
 * NOT done here — each executor validates its own args (ToolValidator) and
 * throws a field-level ToolArgumentError on invalid input.
 *
 * The granular executors are written to the MCP tool-result convention
 * (`{ content, structuredContent }`) because they are the implementation
 * contract of the compound layer. The compound surface answers with the
 * ACTION'S PAYLOAD, so the envelope is unwrapped here — otherwise one
 * action of a tool answers with a bare payload and the next with a
 * double-wrapped one, and every client has to know which is which.
 */
export function route<TArgs, TResult>(
  executor: (args: TArgs) => Promise<TResult>,
  args: unknown
): Promise<TResult> {
  return executor(args as TArgs).then((result) => unwrapToolResult(result) as TResult);
}

/** Unwrap `{ content, structuredContent }` down to the payload it carries. */
function unwrapToolResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const envelope = result as { content?: unknown; structuredContent?: unknown };
  if (!("structuredContent" in envelope) || !("content" in envelope)) return result;
  return envelope.structuredContent;
}

export function withoutAction<TArgs extends { action: string }>(
  args: TArgs
): Omit<TArgs, "action"> {
  const { action, ...rest } = args;
  void action;
  return rest;
}
