import { vi } from "vitest";
import type { ProjectManagementService } from "../../services/ProjectManagementService";
import { partialFake } from "./aiFakes";

/**
 * In-memory GitHub boundary of `materialize_tasks`: what a call writes (issues, labels, milestones,
 * sprints, board items, blocked-by edges, PRD sub-issue links) is there for the next call, so a re-run
 * can be driven against what the first one left. Every write is a `vi.fn` a test can fail or count.
 *
 * Like the real repository, an issue is created with the labels that exist and silently without the
 * others, which is why the labels are written first. An issue update replaces the label set (the
 * labels that exist), as `updateIssue` does; sprint membership is its own record (the iteration
 * value of a board item), not tied to `addProjectItem`.
 */
export function materializationGitHub() {
  const issues: Array<{
    id: string;
    number: number;
    title: string;
    description: string;
    labels: string[];
    milestoneId?: string;
  }> = [];
  const milestones: Array<{ id: string; number: number; title: string }> = [];
  const sprints: Array<{ id: string; title: string }> = [];
  const labelNames: string[] = ["ai-generated"];

  /** What a create that reached GitHub leaves behind. */
  const writeIssue = async (d: {
    title: string;
    description: string;
    labels?: string[];
    milestoneId?: string;
  }) => {
    const issue = {
      id: `I_${issues.length + 1}`,
      number: issues.length + 1,
      title: d.title,
      description: d.description,
      milestoneId: d.milestoneId,
      labels: (d.labels ?? []).filter((label) => labelNames.includes(label)),
    };
    issues.push(issue);
    return issue;
  };
  const createIssue = vi.fn(writeIssue);
  const createMilestone = vi.fn(async (d: { title: string }) => {
    // Like GitHub: milestone titles are unique whatever the state.
    if (milestones.some((m) => m.title === d.title)) {
      throw Object.assign(new Error("Validation Failed: already_exists"), { status: 422 });
    }
    const m = { id: `M_${milestones.length + 1}`, number: milestones.length + 1, title: d.title };
    milestones.push(m);
    return m;
  });
  // Like the real sprint repository: sprints belong to a project, none is guessed.
  const listSprints = vi.fn(async (_status: string, projectId?: string) => {
    if (!projectId) throw new Error("projectId is required");
    return sprints;
  });
  // Sprint membership: the issue node ids holding each sprint's iteration value.
  const sprintMembers = new Map<string, Set<string>>();
  const addIssuesToSprint = vi.fn(
    async (d: { sprintId: string; projectId?: string; issueIds: string[] }) => {
      if (!d.projectId) throw new Error("projectId is required");
      const members = sprintMembers.get(d.sprintId) ?? new Set<string>();
      for (const id of d.issueIds) members.add(id);
      sprintMembers.set(d.sprintId, members);
      return {
        success: true,
        addedIssues: d.issueIds.length,
        failed: [] as Array<{ issue: string; reason: string }>,
        message: "",
      };
    }
  );
  const getSprintItems = vi.fn(async (sprintId: string, _projectId: string) => ({
    items: [...(sprintMembers.get(sprintId) ?? [])].map((issueId) => ({
      itemId: `PVTI_${issueId}`,
      issueId,
      issueNumber: issues.find((i) => i.id === issueId)?.number ?? 0,
      state: "OPEN",
    })),
    truncated: false,
  }));
  const createSprint = vi.fn(async (d: { title: string }) => {
    const s = { id: `S_${sprints.length + 1}`, title: d.title };
    sprints.push(s);
    return s;
  });
  // Project membership, keyed by issue node id.
  const projectItems = new Map<string, string[]>();
  const addProjectItem = vi.fn(async (d: { projectId: string; contentId: string }) => {
    projectItems.set(d.contentId, [...(projectItems.get(d.contentId) ?? []), d.projectId]);
    return {};
  });
  const getIssueProjectMembership = vi.fn(async (issueId: string) => ({
    projectIds: projectItems.get(issueId) ?? [],
  }));
  // Like GitHub: newest-first or oldest-first connection pages, `limit` per page.
  const listIssuesPaged = vi.fn(
    async (o: { labels?: string[]; limit: number; cursor?: string; direction?: string }) => {
      const matching = issues.filter((i) => (o.labels ?? []).every((l) => i.labels.includes(l)));
      const ordered = o.direction === "asc" ? matching : [...matching].reverse();
      const start = o.cursor ? Number(o.cursor) : 0;
      const items = ordered.slice(start, start + o.limit);
      const end = start + items.length;
      const hasMore = end < ordered.length;
      return {
        items,
        pageInfo: { hasMore, ...(hasMore ? { nextCursor: String(end) } : {}) },
        truncated: false,
        view: "summary",
      };
    }
  );
  // Native blocked-by edges, keyed by the blocked issue's node id.
  const edges = new Map<string, number[]>();
  const addIssueBlocker = vi.fn(async (issueId: string, blockingId: string) => {
    const blocker = issues.find((i) => i.id === blockingId);
    edges.set(issueId, [...(edges.get(issueId) ?? []), blocker?.number ?? 0]);
    return {};
  });
  const listIssueBlockers = vi.fn(async (issueId: string) =>
    (edges.get(issueId) ?? []).map((n) => ({ blockingIssueNumber: n }))
  );
  const subIssueLinks: Array<{ parent: number; child: number }> = [];
  const addSubIssue = vi.fn(async (parent: number, child: number) => {
    subIssueLinks.push({ parent, child });
    return {};
  });
  const getParentIssue = vi.fn(async (child: number) => {
    const link = subIssueLinks.find((l) => l.child === child);
    return link ? { number: link.parent } : null;
  });
  const updateIssue = vi.fn(
    async (issueId: string, u: { milestoneId?: string; labels?: string[] }) => {
      const issue = issues.find((i) => i.id === issueId);
      if (!issue) throw new Error(`Issue not found: ${issueId}`);
      if (u.milestoneId !== undefined) issue.milestoneId = u.milestoneId;
      if (u.labels) issue.labels = u.labels.filter((label) => labelNames.includes(label));
      return issue;
    }
  );
  const createLabel = vi.fn(async (d: { name: string }) => {
    labelNames.push(d.name);
    return { id: labelNames.length, name: d.name, color: "ededed", description: "" };
  });
  const pms = partialFake<ProjectManagementService>({
    issues: {
      listIssuesPaged,
      getIssueProjectMembership,
      createIssue,
      updateIssue,
      addIssueBlocker,
      listIssueBlockers,
    } as never,
    labels: {
      listLabels: async () => labelNames.map((name, id) => ({ id, name })),
      createLabel,
    } as never,
    milestones: { listMilestones: async () => milestones, createMilestone } as never,
    sprints: {
      listSprints,
      createSprint,
      addIssuesToSprint,
      getSprintItems,
    } as never,
    linking: { addProjectItem } as never,
    subIssues: { addSubIssue, getParentIssue } as never,
  });
  return {
    pms,
    addIssueBlocker,
    createLabel,
    labelNames,
    createIssue,
    writeIssue,
    createMilestone,
    createSprint,
    listSprints,
    addIssuesToSprint,
    getSprintItems,
    sprintMembers,
    updateIssue,
    addProjectItem,
    addSubIssue,
    subIssueLinks,
    issues,
    milestones,
    sprints,
    listIssuesPaged,
    /** The blocked-by edges GitHub holds, as `[blocked task title, blocking task title]`. */
    blockedBy: () =>
      [...edges].flatMap(([blocked, blockers]) =>
        blockers.map((n): [string, string] => [
          issues.find((i) => i.id === blocked)?.title ?? "?",
          issues.find((i) => i.number === n)?.title ?? "?",
        ])
      ),
  };
}
