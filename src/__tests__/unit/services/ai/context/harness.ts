import type { LanguageModel } from "ai";
import { type Mock, vi } from "vitest";
import type { Issue } from "../../../../../domain/types";
import type { ProjectManagementService } from "../../../../../services/ProjectManagementService";
import { partialFake } from "../../../../helpers/aiFakes";

/** A model object the way the AI SDK exposes it (`modelId`, `provider`). */
export const fakeModel = {
  modelId: "test-model-1",
  provider: "test-provider",
} as unknown as LanguageModel;

/** An AI factory that serves `model` for every role (or none). */
export function fakeFactory(model: LanguageModel | null = fakeModel): {
  getModel: Mock;
  getBestAvailableModel: Mock;
} {
  return {
    getModel: vi.fn().mockReturnValue(model),
    getBestAvailableModel: vi.fn().mockReturnValue(model),
  };
}

/** A `generateText` result in the ai@7 shape: usage counts are `{ total }` objects. */
export function modelResult(output: unknown, usage = { input: 100, output: 20 }) {
  return {
    output,
    usage: { inputTokens: { total: usage.input }, outputTokens: { total: usage.output } },
  };
}

export function makeIssue(number: number, overrides: Partial<Issue> = {}): Issue {
  return {
    id: `I_node_${number}`,
    number,
    title: `Issue ${number}`,
    description: `Body of issue ${number}`,
    status: "open",
    assignees: [],
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    url: `https://github.com/o/r/issues/${number}`,
    ...overrides,
  };
}

export interface FakePMS {
  pms: ProjectManagementService;
  issues: Record<
    | "getIssue"
    | "listIssues"
    | "listIssuesPage"
    | "listIssuesPaged"
    | "updateIssue"
    | "createIssue"
    | "createIssueComment",
    Mock
  >;
  labels: Record<"listLabels" | "createLabel", Mock>;
  sprints: { getCurrentSprint: Mock };
  milestones: Record<"listMilestones" | "createMilestone", Mock>;
  linking: { listProjectItems: Mock; listProjectItemsPage: Mock };
}

/**
 * A ProjectManagementService fake with only the GitHub boundary methods the AI
 * services use; everything is a mock so tests assert the writes that happened.
 * Defaults: no issues, no labels, no sprint (loader reports a gap), no milestones.
 */
export function fakePMS(over: { issues?: Issue[] } = {}): FakePMS {
  const all = over.issues ?? [];
  const issues = {
    getIssue: vi.fn(
      async (id: string) => all.find((i) => String(i.number) === id || i.id === id) ?? null
    ),
    listIssues: vi.fn(async () => all),
    listIssuesPage: vi.fn(async () => ({ issues: all, totalCount: all.length, truncated: false })),
    listIssuesPaged: vi.fn(async () => ({
      items: all,
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary" as const,
    })),
    updateIssue: vi.fn(
      async (id: string) => all.find((i) => i.id === id || String(i.number) === id) ?? makeIssue(0)
    ),
    createIssue: vi.fn(async (data: { title: string; description: string; labels?: string[] }) =>
      makeIssue(900, {
        title: data.title,
        description: data.description,
        labels: data.labels ?? [],
      })
    ),
    createIssueComment: vi.fn(async () => ({ id: 1 })),
  };
  const labels = {
    listLabels: vi.fn(
      async () => [] as Array<{ id: number; name: string; color: string; description: string }>
    ),
    createLabel: vi.fn(async (d: { name: string }) => ({
      id: 1,
      name: d.name,
      color: "",
      description: "",
    })),
  };
  const sprints = { getCurrentSprint: vi.fn(async () => null) };
  const milestones = {
    listMilestones: vi.fn(async () => [] as Array<{ title: string; dueDate?: string }>),
    createMilestone: vi.fn(async (d: { title: string }) => ({
      id: `M_${d.title}`,
      title: d.title,
    })),
  };
  const listProjectItems = vi.fn(async () => [] as unknown[]);
  // One complete page of whatever `listProjectItems` is set to return; a test of paging replaces it.
  const listProjectItemsPage = vi.fn(async () => {
    const items = await listProjectItems();
    return {
      items,
      total: items.length,
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary" as const,
    };
  });
  const linking = { listProjectItems, listProjectItemsPage };
  const pms = partialFake<ProjectManagementService>({
    issues,
    labels,
    sprints,
    milestones,
    linking,
  } as unknown as Partial<ProjectManagementService>);
  return { pms, issues, labels, sprints, milestones, linking } as unknown as FakePMS;
}

/**
 * Makes the fake serve `items` the way GitHub does: `listProjectItems` stops at its `limit`,
 * `listProjectItemsPage` pages by `limit` and an opaque cursor.
 */
export function serveProjectItems(fake: FakePMS, items: unknown[]): void {
  fake.linking.listProjectItems.mockImplementation(async (d?: { limit?: number }) =>
    items.slice(0, d?.limit ?? 50)
  );
  fake.linking.listProjectItemsPage.mockImplementation(
    async (d: { limit: number; cursor?: string }) => {
      const start = d.cursor ? Number(d.cursor) : 0;
      const page = items.slice(start, start + d.limit);
      const end = start + page.length;
      const hasMore = end < items.length;
      return {
        items: page,
        total: items.length,
        pageInfo: { hasMore, ...(hasMore ? { nextCursor: String(end) } : {}) },
        truncated: false,
        view: "summary" as const,
      };
    }
  );
}

export function label(name: string, description = "") {
  return { id: 1, name, color: "ffffff", description };
}
