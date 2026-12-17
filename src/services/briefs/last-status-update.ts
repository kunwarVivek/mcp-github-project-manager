import type { PostedStatusUpdate } from "./types";

/** Sprint goals are stored as status updates carrying this marker; they are not project status. */
const GOAL_MARKER = /<!-- sprint-goal:\S+ -->\s*$/;

const PAGE_SIZE = 10;
const MAX_PAGES = 3;

interface StatusUpdateRow {
  id: string;
  body: string;
  status: string | null;
  createdAt: string;
}

/** One newest-first page of the project's status updates (`ProjectStatusService.listStatusUpdates` satisfies it). */
export type ListStatusUpdates = (
  projectId: string,
  first: number,
  after?: string
) => Promise<{
  statusUpdates: StatusUpdateRow[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
}>;

/**
 * The newest status update that is a project status, not a sprint goal. Scans at most
 * {@link MAX_PAGES} pages: an older one is as good as none for a "since the last update" read.
 */
export function createLastStatusUpdateReader(
  list: ListStatusUpdates
): (projectId: string) => Promise<PostedStatusUpdate | undefined> {
  return async (projectId) => {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await list(projectId, PAGE_SIZE, after);
      const found = result.statusUpdates.find((u) => !GOAL_MARKER.test(u.body));
      if (found !== undefined) {
        return { id: found.id, createdAt: found.createdAt, status: found.status, body: found.body };
      }
      if (!result.pageInfo.hasNextPage || !result.pageInfo.endCursor) return undefined;
      after = result.pageInfo.endCursor;
    }
    return undefined;
  };
}
