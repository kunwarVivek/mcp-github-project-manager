import type { ProjectItem } from "../../domain/types";
import type { ProjectLinkingService } from "../ProjectLinkingService";

const PAGE_SIZE = 100;

/**
 * A project's items read page by page (GitHub's order). Without `max` the read runs to the
 * end of the project; with it, the read stops once `max` items are held and `hasMore` says
 * whether the project holds more.
 */
export async function readProjectItems(
  linking: Pick<ProjectLinkingService, "listProjectItemsPage">,
  projectId: string,
  max = Number.POSITIVE_INFINITY
): Promise<{ items: ProjectItem[]; total: number; hasMore: boolean }> {
  const items: ProjectItem[] = [];
  let cursor: string | undefined;
  let total: number | undefined;
  let hasMore = false;
  do {
    const page = await linking.listProjectItemsPage({
      projectId,
      limit: Math.min(PAGE_SIZE, max - items.length),
      cursor,
    });
    items.push(...page.items);
    total ??= page.total;
    hasMore = page.pageInfo.hasMore && !!page.pageInfo.nextCursor;
    cursor = hasMore ? page.pageInfo.nextCursor : undefined;
  } while (cursor && items.length < max);
  return { items, total: total ?? items.length, hasMore };
}
