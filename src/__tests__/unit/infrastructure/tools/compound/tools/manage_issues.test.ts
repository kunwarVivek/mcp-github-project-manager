import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { UnknownIssueTypeError } from "../../../../../../domain/errors";
import type { Issue, IssueDependency } from "../../../../../../domain/types";
import type { IssueComment } from "../../../../../../infrastructure/github/repositories/GitHubIssueCommentRepository";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageIssues } from "../../../../../../infrastructure/tools/compound/tools/manage_issues/executor";
import { manageIssuesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_issues/schema";
import { IssueService } from "../../../../../../services/IssueService";
import { SubIssueService } from "../../../../../../services/SubIssueService";
import { asFactory } from "../../../../../helpers/mockTypes";

const pms = vi.hoisted(() => ({ issues: undefined as unknown, subIssues: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ issues: pms.issues, subIssues: pms.subIssues }),
  getRepoFactory: () => factoryHolder.factory,
}));

const factoryHolder = vi.hoisted(() => ({ factory: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/tool-factory", () => ({
  createGitHubFactory: () => factoryHolder.factory,
}));

const issue = (number: number, extra: Partial<Issue> = {}): Issue => ({
  id: `I_${number}`,
  number,
  title: `Issue ${number}`,
  description: `Body ${number}`,
  status: "open",
  assignees: ["octocat"],
  labels: ["bug"],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  url: `https://github.com/o/r/issues/${number}`,
  ...extra,
});

const issues = [1, 2, 3, 4, 5].map((n) => issue(n));

/** A GraphQL-like issue connection over `issues`; `endCursor` = index of the last node returned. */
function fakeIssueRepo() {
  const filters: Array<Record<string, unknown>> = [];
  return {
    filters,
    create: vi.fn(async (data: { title: string }) => issue(42, { title: data.title })),
    update: vi.fn(async (id: string, data: Partial<Issue>) => issue(Number(id), { ...data })),
    findById: vi.fn(async (id: string) => issues.find((i) => String(i.number) === id) ?? null),
    setIssueType: vi.fn(async () => ({ name: "Bug", id: "IT_1" })),
    resolveIssueType: vi.fn(async (reference: string) => ({ id: "IT_1", name: reference })),
    findIssuePage: vi.fn(
      async (options: { limit: number; after?: string } & Record<string, unknown>) => {
        filters.push(options);
        const start = options.after === undefined ? 0 : Number(options.after) + 1;
        const nodes = issues.slice(start, start + options.limit);
        const last = start + nodes.length - 1;
        return {
          nodes,
          pageInfo: {
            hasNextPage: last < issues.length - 1,
            endCursor: nodes.length > 0 ? String(last) : null,
          },
          totalCount: issues.length,
        };
      }
    ),
    listBlockers: vi.fn(
      async (): Promise<IssueDependency[]> => [
        {
          issueId: "I_1",
          issueNumber: 1,
          blockingIssueId: "I_2",
          blockingIssueNumber: 2,
          title: "Blocker",
          state: "OPEN",
        },
      ]
    ),
    addBlocker: vi.fn(
      async (): Promise<IssueDependency> => ({
        issueId: "I_1",
        issueNumber: 1,
        blockingIssueId: "I_2",
        blockingIssueNumber: 2,
      })
    ),
    removeBlocker: vi.fn(async () => undefined),
    listIssueTypes: vi.fn(async () => [
      { name: "Bug", description: "Something broke", id: "IT_1" },
    ]),
  };
}

const comments: IssueComment[] = [1, 2, 3].map((id) => ({
  id,
  body: `comment ${id} ${"x".repeat(300)}`,
  user: "octocat",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
}));

describe("manage_issues", () => {
  let issueRepo: ReturnType<typeof fakeIssueRepo>;
  const commentRepo = {
    pages: [] as number[],
    delete: vi.fn(async () => undefined),
    listPage: vi.fn(
      async (_issue: number, { page, perPage }: { page: number; perPage: number }) => {
        commentRepo.pages.push(page);
        return { items: comments.slice((page - 1) * perPage, page * perPage) };
      }
    ),
  };
  const draftRepo = {
    delete: vi.fn(async () => undefined),
    create: vi.fn(async (data: { title: string }) => ({
      itemId: "PVTI_1",
      draftIssueId: "DI_1",
      title: data.title,
      body: "",
    })),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    issueRepo = fakeIssueRepo();
    commentRepo.pages = [];
    pms.issues = new IssueService(
      asFactory({
        createIssueRepository: () => issueRepo,
        createIssueCommentRepository: () => commentRepo,
        createDraftIssueRepository: () => draftRepo,
      })
    );
  });

  describe("list", () => {
    it("lists every issue exactly once by following nextCursor and reports the total on the first page only", async () => {
      const seen: number[] = [];
      const totals: Array<number | undefined> = [];
      let cursor: string | undefined;
      do {
        const page = (await executeManageIssues({
          action: "list",
          status: "open",
          sort: "created",
          direction: "desc",
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<Record<string, unknown>>;
        expect(listResultViolations(page)).toEqual([]);
        totals.push(page.total);
        for (const item of page.items) {
          expect(Object.keys(item).sort()).toEqual([
            "assignees",
            "id",
            "labels",
            "number",
            "status",
            "title",
            "updatedAt",
            "url",
          ]);
          seen.push(item.number as number);
        }
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([1, 2, 3, 4, 5]);
      expect(totals).toEqual([5, undefined, undefined]);
    });

    it("passes the none / * sentinels for assignee and milestone to GitHub unchanged", async () => {
      await executeManageIssues({
        action: "list",
        status: "closed",
        milestone: "none",
        assignee: "*",
        sort: "updated",
        direction: "asc",
        limit: 10,
        view: "detail",
      });

      expect(issueRepo.filters[0]).toMatchObject({
        state: "closed",
        milestoneId: "none",
        assignee: "*",
        sort: "updated",
        direction: "asc",
        limit: 10,
      });
    });

    it("returns the full issue in the detail view", async () => {
      const page = (await executeManageIssues({
        action: "list",
        status: "open",
        sort: "created",
        direction: "desc",
        limit: 100,
        view: "detail",
      })) as ListResult<Issue>;

      expect(page.view).toBe("detail");
      expect(page.items[0]).toMatchObject({
        description: "Body 1",
        createdAt: "2026-01-01T00:00:00Z",
      });
    });
  });

  describe("list_comments", () => {
    it("pages through every comment once and shortens bodies in the summary view", async () => {
      const seen: number[] = [];
      let cursor: string | undefined;
      do {
        const page = (await executeManageIssues({
          action: "list_comments",
          issueNumber: 7,
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<{ id: number; excerpt: string }>;
        expect(listResultViolations(page)).toEqual([]);
        for (const item of page.items) {
          expect(item.excerpt.length).toBeLessThanOrEqual(201);
          seen.push(item.id);
        }
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([1, 2, 3]);
      expect(commentRepo.pages).toEqual([1, 2]);
    });

    it("returns the whole comment in the detail view", async () => {
      const page = (await executeManageIssues({
        action: "list_comments",
        issueNumber: 7,
        limit: 100,
        view: "detail",
      })) as ListResult<IssueComment>;

      expect(page.items[0].body).toBe(comments[0].body);
    });
  });

  describe("create", () => {
    it("answers with the issue and a read that is valid for the tool", async () => {
      const outcome = (await executeManageIssues({ action: "create", title: "Fix it" })) as {
        ok: boolean;
        data: Issue;
        nextActions: Array<{ tool: string; args: unknown }>;
      };

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ number: 42, title: "Fix it" });
      for (const next of outcome.nextActions) {
        expect(next.tool).toBe("manage_issues");
        expect(manageIssuesTool.schema.safeParse(next.args).success).toBe(true);
      }
    });

    it("does not report success when the type could not be set: ok:false with the created issue, so the caller never creates it twice", async () => {
      issueRepo.setIssueType.mockRejectedValueOnce(
        new Error("Resource not accessible by integration")
      );

      const outcome = (await executeManageIssues({
        action: "create",
        title: "Fix it",
        type: "Spike",
      })) as {
        ok: boolean;
        code: string;
        data: Issue;
        failures: Array<{ target: string; reason: string }>;
        nextActions: Array<{ args: Record<string, unknown>; effect: string }>;
      };

      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe("ISSUE_TYPE_NOT_SET");
      expect(outcome.data.number).toBe(42);
      expect(outcome.failures).toEqual([
        { target: "#42", reason: "Resource not accessible by integration" },
      ]);
      expect(issueRepo.create).toHaveBeenCalledOnce();
      // the recommended repair is an update of the existing issue, not another create
      const repair = outcome.nextActions.find((n) => n.args.action === "update");
      expect(repair?.args).toEqual({ action: "update", issueId: "42", type: "Spike" });
      for (const next of outcome.nextActions) {
        expect(manageIssuesTool.schema.safeParse(next.args).success).toBe(true);
      }
    });

    it("an unknown type is refused before anything is written: UNKNOWN_ISSUE_TYPE with the available types, no issue created", async () => {
      issueRepo.resolveIssueType.mockRejectedValueOnce(
        new UnknownIssueTypeError("Spike", ["Task", "Bug", "Feature"])
      );

      const outcome = (await executeManageIssues({
        action: "create",
        title: "Fix it",
        type: "Spike",
      })) as {
        ok: boolean;
        code: string;
        state: { requested: string; available: string[] };
        nextActions: Array<{ tool: string; args: Record<string, unknown> }>;
      };

      expect(outcome).toMatchObject({ ok: false, code: "UNKNOWN_ISSUE_TYPE" });
      expect(outcome.state).toEqual({ requested: "Spike", available: ["Task", "Bug", "Feature"] });
      expect(outcome.nextActions[0]).toMatchObject({
        tool: "manage_issues",
        args: { action: "list_issue_types" },
      });
      for (const next of outcome.nextActions) {
        expect(manageIssuesTool.schema.safeParse(next.args).success).toBe(true);
      }
      expect(issueRepo.create).not.toHaveBeenCalled();
      expect(issueRepo.setIssueType).not.toHaveBeenCalled();
    });
  });

  describe("get / update", () => {
    it("get of an issue that does not exist is an error, not a null payload", async () => {
      await expect(executeManageIssues({ action: "get", issueId: "999" })).rejects.toThrow(/999/);
    });

    it("update with nothing to change is a refusal with a code and writes nothing", async () => {
      const outcome = await executeManageIssues({ action: "update", issueId: "3" });

      expect(outcome).toMatchObject({ ok: false, code: "NOTHING_TO_UPDATE" });
      expect(issueRepo.update).not.toHaveBeenCalled();
    });

    it("update with an unknown type is refused with the available types, before anything is written", async () => {
      issueRepo.setIssueType.mockRejectedValueOnce(
        new UnknownIssueTypeError("Chore", ["Task", "Bug", "Feature"])
      );

      const outcome = (await executeManageIssues({
        action: "update",
        issueId: "3",
        title: "Renamed",
        type: "Chore",
      })) as {
        ok: boolean;
        code: string;
        state: { requested: string; available: string[] };
        nextActions: Array<{ tool: string; args: Record<string, unknown> }>;
      };

      expect(outcome).toMatchObject({ ok: false, code: "UNKNOWN_ISSUE_TYPE" });
      expect(outcome.state).toEqual({ requested: "Chore", available: ["Task", "Bug", "Feature"] });
      expect(outcome.nextActions[0]).toMatchObject({
        tool: "manage_issues",
        args: { action: "list_issue_types" },
      });
      expect(issueRepo.update).not.toHaveBeenCalled();
    });

    it("update reports a label GitHub dropped, with the issue and a create-label next action", async () => {
      issueRepo.update.mockResolvedValueOnce(issue(3, { labels: ["bug"] }));

      const outcome = (await executeManageIssues({
        action: "update",
        issueId: "3",
        labels: ["Bug", "ghost"],
      })) as {
        ok: boolean;
        code: string;
        data: { labels: string[] };
        failures: Array<{ target: string }>;
        nextActions: Array<{ tool: string; args: Record<string, unknown> }>;
      };

      expect(outcome).toMatchObject({ ok: false, code: "LABEL_NOT_FOUND" });
      expect(outcome.data.labels).toEqual(["bug"]);
      expect(outcome.failures.map((f) => f.target)).toEqual(["ghost"]);
      expect(outcome.nextActions[0]).toMatchObject({
        tool: "manage_labels",
        args: { action: "create", name: "ghost" },
      });
    });

    it("create reports a dropped label and succeeds when every label was applied", async () => {
      issueRepo.create.mockResolvedValueOnce(issue(42, { labels: ["bug"] }));
      const partial = await executeManageIssues({
        action: "create",
        title: "T",
        labels: ["bug", "ghost"],
      });
      expect(partial).toMatchObject({
        ok: false,
        code: "LABEL_NOT_FOUND",
        failures: [{ target: "ghost" }],
      });

      issueRepo.create.mockResolvedValueOnce(issue(43, { labels: ["bug"] }));
      const clean = await executeManageIssues({ action: "create", title: "T", labels: ["bug"] });
      expect(clean).toMatchObject({ ok: true });
    });

    it("update changes only what was given", async () => {
      await executeManageIssues({ action: "update", issueId: "3", labels: ["ux"] });

      const [id, patch] = issueRepo.update.mock.calls[0];
      expect(id).toBe("3");
      expect(patch).toEqual({ labels: ["ux"] });
    });
  });

  describe("drafts", () => {
    it("create_draft returns both ids and recommends converting the draft with its item id", async () => {
      const outcome = (await executeManageIssues({
        action: "create_draft",
        projectId: "PVT_1",
        title: "Idea",
      })) as {
        ok: boolean;
        data: { itemId: string; draftIssueId: string };
        nextActions: Array<{ args: Record<string, unknown> }>;
      };

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ itemId: "PVTI_1", draftIssueId: "DI_1" });
      expect(outcome.nextActions[0].args).toEqual({ action: "convert_draft", itemId: "PVTI_1" });
      expect(manageIssuesTool.schema.safeParse(outcome.nextActions[0].args).success).toBe(true);
    });
  });

  describe("dependencies and types", () => {
    it("list_dependencies returns the complete list in the requested view", async () => {
      const page = (await executeManageIssues({
        action: "list_dependencies",
        issueId: "1",
        dependencyDirection: "blocked_by",
        view: "summary",
      })) as ListResult<Record<string, unknown>>;

      expect(listResultViolations(page)).toEqual([]);
      expect(page.pageInfo.hasMore).toBe(false);
      expect(page.truncated).toBe(false);
      expect(page.items).toEqual([{ blockingIssueNumber: 2, title: "Blocker", state: "OPEN" }]);
    });

    it("add_blocker recommends reviewing the blockers, and the call is valid", async () => {
      const outcome = (await executeManageIssues({
        action: "add_blocker",
        issueId: "1",
        blockingIssueId: "2",
      })) as { ok: boolean; nextActions: Array<{ args: unknown }> };

      expect(outcome.ok).toBe(true);
      expect(issueRepo.addBlocker).toHaveBeenCalledWith("1", "2");
      expect(manageIssuesTool.schema.safeParse(outcome.nextActions[0].args).success).toBe(true);
    });

    it("list_issue_types lists the organization's types", async () => {
      const page = (await executeManageIssues({
        action: "list_issue_types",
        view: "summary",
      })) as ListResult<{ name: string }>;

      expect(page.items.map((t) => t.name)).toEqual(["Bug"]);
    });
  });

  describe("sub-issues", () => {
    it("lists the sub-issues of the configured repository page by page", async () => {
      const subs = [11, 12, 13].map((number) => ({
        id: `I_${number}`,
        number,
        title: `Sub ${number}`,
        state: "OPEN" as const,
        url: `https://github.com/o/r/issues/${number}`,
      }));
      const subRepo = {
        getIssueNodeId: vi.fn(async () => "I_parent"),
        listSubIssues: vi.fn(async (_id: string, first: number, after?: string) => {
          const start = after === undefined ? 0 : Number(after) + 1;
          const slice = subs.slice(start, start + first);
          const last = start + slice.length - 1;
          return {
            subIssues: slice,
            summary: { total: 3, completed: 0, percentCompleted: 0 },
            pageInfo: { hasNextPage: last < subs.length - 1, endCursor: String(last) },
            totalCount: subs.length,
          };
        }),
      };
      pms.subIssues = new SubIssueService(asFactory({ createSubIssueRepository: () => subRepo }));

      const seen: number[] = [];
      let cursor: string | undefined;
      do {
        const page = (await executeManageIssues({
          action: "list_sub_issues",
          issueNumber: 10,
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<{ number: number }>;
        expect(listResultViolations(page)).toEqual([]);
        seen.push(...page.items.map((i) => i.number));
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([11, 12, 13]);
    });
  });

  describe("search_advanced", () => {
    it("pages through search results using the cursor GitHub gave", async () => {
      const nodes = [1, 2, 3].map((number) => ({
        id: `I_${number}`,
        number,
        title: `Hit ${number}`,
        state: "OPEN" as const,
        url: `https://github.com/o/r/issues/${number}`,
        labels: { nodes: [{ name: "bug" }] },
        assignees: { nodes: [] },
        repository: { nameWithOwner: "o/r" },
      }));
      const searchRepo = {
        searchIssues: vi.fn(async (_query: string, first: number, after?: string) => {
          const start = after === undefined ? 0 : Number(after) + 1;
          const slice = nodes.slice(start, start + first);
          const last = start + slice.length - 1;
          return {
            totalCount: nodes.length,
            issues: slice,
            pageInfo: { hasNextPage: last < nodes.length - 1, endCursor: String(last) },
          };
        }),
      };
      factoryHolder.factory = { createProjectSearchRepository: () => searchRepo };

      const seen: number[] = [];
      let cursor: string | undefined;
      do {
        const page = (await executeManageIssues({
          action: "search_advanced",
          query: "is:open label:bug",
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<{ number: number }>;
        expect(listResultViolations(page)).toEqual([]);
        seen.push(...page.items.map((i) => i.number));
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([1, 2, 3]);
      expect(searchRepo.searchIssues).toHaveBeenCalledWith("is:open label:bug", 2, undefined);
    });
  });

  describe("dryRun on destructive actions", () => {
    it("previews delete_comment, delete_draft, remove_blocker and remove_sub_issue without writing", async () => {
      const subRepo = {
        getIssueNodeId: vi.fn(async () => "I_x"),
        removeSubIssue: vi.fn(async () => undefined),
      };
      pms.subIssues = new SubIssueService(asFactory({ createSubIssueRepository: () => subRepo }));
      const calls = [
        { action: "delete_comment", commentId: 7, dryRun: true },
        { action: "delete_draft", projectId: "PVT_1", itemId: "PVTI_1", dryRun: true },
        { action: "remove_blocker", issueId: "1", blockingIssueId: "2", dryRun: true },
        { action: "remove_sub_issue", parentIssueNumber: 10, subIssueNumber: 11, dryRun: true },
      ] as const;

      for (const call of calls) {
        const parsed = manageIssuesTool.schema.parse(call);
        const out = (await executeManageIssues(parsed)) as {
          ok: boolean;
          data: { dryRun?: boolean };
        };
        expect(out.ok, call.action).toBe(true);
        expect(out.data.dryRun, call.action).toBe(true);
      }

      expect(commentRepo.delete).not.toHaveBeenCalled();
      expect(draftRepo.delete).not.toHaveBeenCalled();
      expect(issueRepo.removeBlocker).not.toHaveBeenCalled();
      expect(subRepo.removeSubIssue).not.toHaveBeenCalled();
    });

    it("still deletes the comment when dryRun is not set", async () => {
      await executeManageIssues(
        manageIssuesTool.schema.parse({ action: "delete_comment", commentId: 7 })
      );
      expect(commentRepo.delete).toHaveBeenCalledWith(7);
    });
  });

  describe("input contract", () => {
    it("names the unknown parameter and lists the valid ones for the action", () => {
      const message = explainInvalidCall(manageIssuesTool, {
        action: "get",
        issueNumber: 3,
      });

      expect(message).toContain("Unknown parameter 'issueNumber'");
      expect(message).toContain("issueId");
    });

    it("requires the per-action parameters", () => {
      expect(
        explainInvalidCall(manageIssuesTool, { action: "create_comment", body: "x" })
      ).toContain("Missing required parameter 'issueNumber'");
    });

    it("refuses a priority outside high/medium/low", () => {
      expect(
        manageIssuesTool.schema.safeParse({ action: "create", title: "t", priority: "critical" })
          .success
      ).toBe(false);
    });
  });
});
