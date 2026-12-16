import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { ResourceStatus } from "../../../../../../domain/resource-types";
import type { Issue, Milestone } from "../../../../../../domain/types";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageMilestones } from "../../../../../../infrastructure/tools/compound/tools/manage_milestones/executor";
import {
  manageMilestonesSchema,
  manageMilestonesTool,
} from "../../../../../../infrastructure/tools/compound/tools/manage_milestones/schema";
import { MilestoneService } from "../../../../../../services/MilestoneService";
import { asFactory } from "../../../../../helpers/mockTypes";

const pms = vi.hoisted(() => ({ milestones: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ milestones: pms.milestones }),
}));

const milestone = (number: number, extra: Partial<Milestone> = {}): Milestone => ({
  id: `MI_${number}`,
  number,
  title: `Milestone ${number}`,
  description: `About ${number}`,
  status: ResourceStatus.ACTIVE,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  url: `https://github.com/o/r/milestone/${number}`,
  ...extra,
});

const all = [1, 2, 3, 4, 5].map((n) => milestone(n, { dueDate: `2026-0${n}-15T00:00:00Z` }));

/** Runs the executor on the parsed input, as the dispatcher does, so defaulted fields are filled in. */
const run = (input: z.input<typeof manageMilestonesSchema>) =>
  executeManageMilestones(manageMilestonesSchema.parse(input));

/** A GraphQL-like milestone connection: opaque `endCursor` = index of the last node returned. */
function fakeMilestoneRepo() {
  const requests: Array<{ limit: number; after?: string }> = [];
  return {
    requests,
    create: vi.fn(async (data: { title: string }) => milestone(9, { title: data.title })),
    update: vi.fn(async (id: string, data: Partial<Milestone>) =>
      milestone(Number(id), { ...data })
    ),
    delete: vi.fn(async () => undefined),
    findById: vi.fn(
      async (id: string) => all.find((m) => m.id === id || String(m.number) === id) ?? null
    ),
    findPage: vi.fn(async (options: { limit: number; after?: string }) => {
      requests.push({ limit: options.limit, after: options.after });
      const start = options.after === undefined ? 0 : Number(options.after) + 1;
      const nodes = all.slice(start, start + options.limit);
      const last = start + nodes.length - 1;
      return {
        nodes,
        pageInfo: {
          hasNextPage: last < all.length - 1,
          endCursor: nodes.length > 0 ? String(last) : null,
        },
        totalCount: all.length,
      };
    }),
    getOverdue: vi.fn(async () => all.slice(0, 3)),
    findByDueDate: vi.fn(async () => []),
  };
}

const issue = (id: string, status: ResourceStatus, milestoneId: string): Issue => ({
  id,
  number: Number(id.replace("I_", "")),
  title: id,
  description: "",
  status,
  assignees: [],
  labels: [],
  milestoneId,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  url: "https://github.com/o/r/issues/1",
});

describe("manage_milestones", () => {
  let repo: ReturnType<typeof fakeMilestoneRepo>;
  let issueRepo: { findByMilestone: ReturnType<typeof vi.fn>; findAll: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    repo = fakeMilestoneRepo();
    issueRepo = {
      findByMilestone: vi.fn(async () => [
        issue("I_1", ResourceStatus.ACTIVE, "MI_1"),
        issue("I_2", ResourceStatus.CLOSED, "MI_1"),
      ]),
      findAll: vi.fn(async () => []),
    };
    pms.milestones = new MilestoneService(
      asFactory({ createMilestoneRepository: () => repo, createIssueRepository: () => issueRepo })
    );
  });

  describe("update to closed", () => {
    const closeArgs = { action: "update", milestoneId: "1", state: "closed" } as const;

    it("is refused with MILESTONE_HAS_OPEN_ITEMS and writes nothing while issues are open", async () => {
      const outcome = await run(closeArgs);

      expect(repo.update).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        ok: false,
        code: "MILESTONE_HAS_OPEN_ITEMS",
        state: { openCount: 1, openIssues: [{ number: 1 }], truncated: false },
      });
      const { nextActions } = outcome as { nextActions: Array<{ args: Record<string, unknown> }> };
      expect(nextActions.map((n) => n.args)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: "update", dryRun: true, state: "closed" }),
          expect.objectContaining({ action: "update", confirm: true, state: "closed" }),
        ])
      );
      for (const n of nextActions) {
        expect(manageMilestonesTool.schema.safeParse(n.args).success).toBe(true);
      }
    });

    it("previews the open issues with dryRun and writes nothing", async () => {
      const outcome = await run({ ...closeArgs, dryRun: true });

      expect(repo.update).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        ok: true,
        data: { dryRun: true, wouldClose: true, openCount: 1, openIssues: [{ number: 1 }] },
      });
      const output = manageMilestonesTool.specs.find((s) => s.name === "update")?.output;
      expect(output?.safeParse(outcome).success).toBe(true);
    });

    it("closes with confirm: true although issues are open", async () => {
      const outcome = await run({ ...closeArgs, confirm: true });

      expect(repo.update).toHaveBeenCalledOnce();
      expect(outcome).toMatchObject({ ok: true });
    });

    it("closes an empty milestone without confirm", async () => {
      issueRepo.findByMilestone.mockResolvedValue([issue("I_2", ResourceStatus.CLOSED, "MI_1")]);

      const outcome = await run(closeArgs);

      expect(repo.update).toHaveBeenCalledOnce();
      expect(outcome).toMatchObject({ ok: true });
    });

    it("does not look at issues when the update does not close", async () => {
      await run({ action: "update", milestoneId: "1", title: "Renamed" });
      expect(issueRepo.findByMilestone).not.toHaveBeenCalled();
    });
  });

  describe("list", () => {
    it("lists every milestone exactly once by following nextCursor, summary view by default", async () => {
      const seen: number[] = [];
      let cursor: string | undefined;
      let first = true;
      do {
        const page = (await executeManageMilestones({
          action: "list",
          status: "open",
          sort: "due_date",
          direction: "asc",
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<Record<string, unknown>>;
        expect(listResultViolations(page)).toEqual([]);
        expect(page.view).toBe("summary");
        // total is exact on the first page only
        expect(page.total).toBe(first ? all.length : undefined);
        first = false;
        for (const item of page.items) {
          expect(Object.keys(item).sort()).toEqual(["dueDate", "id", "number", "status", "title"]);
          seen.push(item.number as number);
        }
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([1, 2, 3, 4, 5]);
      expect(repo.requests.map((r) => r.after)).toEqual([undefined, "1", "3"]);
    });

    it("returns full milestones in the detail view", async () => {
      const page = (await executeManageMilestones({
        action: "list",
        status: "open",
        sort: "due_date",
        direction: "asc",
        limit: 100,
        view: "detail",
      })) as ListResult<Milestone>;

      expect(page.view).toBe("detail");
      expect(page.items[0]).toMatchObject({ description: "About 1", url: all[0].url });
      expect(page.pageInfo.hasMore).toBe(false);
    });

    it("rejects a cursor that is not one of ours instead of restarting from page one", async () => {
      await expect(
        executeManageMilestones({
          action: "list",
          status: "open",
          sort: "due_date",
          direction: "asc",
          limit: 2,
          view: "summary",
          cursor: "bogus",
        })
      ).rejects.toThrow(/Invalid cursor/);
      expect(repo.findPage).not.toHaveBeenCalled();
    });
  });

  describe("get_overdue", () => {
    it("says when it cut the list: truncated with the full count, never a silent cap", async () => {
      issueRepo.findAll.mockResolvedValue([]);

      const page = (await executeManageMilestones({
        action: "get_overdue",
        limit: 2,
        view: "summary",
        includeEmpty: false,
      })) as ListResult<Record<string, unknown>>;

      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(3);
      expect(page.truncated).toBe(true);
      expect(page.pageInfo.hasMore).toBe(true);
      // the summary view carries the metrics, not the issue lists
      expect(page.items[0]).not.toHaveProperty("issues");
      expect(page.items[0]).toHaveProperty("completionPercentage");
    });

    it("includes each milestone's issues only in the detail view", async () => {
      const page = (await executeManageMilestones({
        action: "get_overdue",
        limit: 10,
        view: "detail",
        includeEmpty: false,
      })) as ListResult<{ issues?: unknown[] }>;

      expect(page.truncated).toBe(false);
      expect(page.items[0].issues).toHaveLength(2);
    });

    describe("with empty past-due milestones", () => {
      const live = milestone(1, {
        dueDate: "2026-01-15T00:00:00Z",
        progress: { percent: 0, complete: 1, total: 3 },
      });
      const empties = [2, 3, 4].map((n) =>
        milestone(n, {
          dueDate: `2026-0${n}-15T00:00:00Z`,
          progress: { percent: 0, complete: 0, total: 0 },
        })
      );

      beforeEach(() => {
        repo.getOverdue.mockResolvedValue([live, ...empties]);
      });

      it("lists only milestones with work, counts the rest once, and never lists every repo issue", async () => {
        const page = (await executeManageMilestones({
          action: "get_overdue",
          limit: 10,
          view: "summary",
          includeEmpty: false,
        })) as ListResult<{ title: string; totalIssues: number; openIssues: number }> & {
          emptyPastDue: { count: number; numbers: number[]; note: string; nextActions: unknown[] };
        };

        expect(page.items.map((m) => m.title)).toEqual(["Milestone 1"]);
        expect(page.items[0]).toMatchObject({ totalIssues: 3, openIssues: 2 });
        expect(page.total).toBe(1);
        expect(page.emptyPastDue).toMatchObject({ count: 3, numbers: [2, 3, 4] });
        expect(page.emptyPastDue.note).toMatch(/3 empty past-due milestones/);
        expect(page.emptyPastDue.nextActions).toHaveLength(1);
        // counts come from the milestones themselves: no per-issue round trips at all
        expect(issueRepo.findAll).not.toHaveBeenCalled();
        expect(issueRepo.findByMilestone).not.toHaveBeenCalled();
      });

      it("includeEmpty lists them again and drops the housekeeping note", async () => {
        const page = (await executeManageMilestones({
          action: "get_overdue",
          limit: 10,
          view: "summary",
          includeEmpty: true,
        })) as ListResult<{ title: string }> & { emptyPastDue?: unknown };

        expect(page.items).toHaveLength(4);
        expect(page.emptyPastDue).toBeUndefined();
      });
    });
  });

  describe("mutations", () => {
    it("create answers with the milestone and a follow-up read that is valid for the tool", async () => {
      const outcome = (await executeManageMilestones({ action: "create", title: "v2" })) as {
        ok: boolean;
        data: Milestone;
        nextActions: Array<{ tool: string; args: unknown; effect: string }>;
      };

      expect(outcome.ok).toBe(true);
      expect(outcome.data.title).toBe("v2");
      expect(outcome.nextActions.length).toBeGreaterThan(0);
      for (const next of outcome.nextActions) {
        expect(next.tool).toBe("manage_milestones");
        expect(manageMilestonesTool.schema.safeParse(next.args).success).toBe(true);
        expect(next.effect).toBe("read");
      }
    });

    it("update with nothing to change is a refusal with a code and writes nothing", async () => {
      const outcome = await run({ action: "update", milestoneId: "3" });

      expect(outcome).toMatchObject({ ok: false, code: "NOTHING_TO_UPDATE" });
      expect(repo.update).not.toHaveBeenCalled();
    });

    it("update changes only the given fields and never sends a state it was not asked for", async () => {
      await run({ action: "update", milestoneId: "3", title: "Renamed" });

      expect(repo.update).toHaveBeenCalledOnce();
      const [, patch] = repo.update.mock.calls[0];
      expect(patch).toEqual({ title: "Renamed" });
    });

    it("delete with dryRun reports the blast radius and deletes nothing", async () => {
      const outcome = (await executeManageMilestones({
        action: "delete",
        milestoneId: "MI_1",
        dryRun: true,
      })) as {
        ok: boolean;
        data: { dryRun: boolean; unassignedIssues: number };
        nextActions: Array<{ args: unknown; effect: string }>;
      };

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ dryRun: true, unassignedIssues: 2 });
      expect(repo.delete).not.toHaveBeenCalled();
      // the recommended next step is the real delete, destructive, and a valid call
      const [confirm] = outcome.nextActions;
      expect(confirm.effect).toBe("destructive");
      expect(manageMilestonesTool.schema.safeParse(confirm.args).success).toBe(true);
      expect(confirm.args).toMatchObject({ action: "delete", dryRun: false });
    });

    it("delete without dryRun deletes", async () => {
      const outcome = await executeManageMilestones({
        action: "delete",
        milestoneId: "MI_1",
        dryRun: false,
      });

      expect(repo.delete).toHaveBeenCalledWith("MI_1");
      expect(outcome).toMatchObject({ ok: true, data: { dryRun: false } });
    });
  });

  describe("input contract", () => {
    it("names the unknown parameter and the valid ones", () => {
      const message = explainInvalidCall(manageMilestonesTool, {
        action: "update",
        milestoneId: "3",
        titel: "typo",
      });

      expect(message).toContain("Unknown parameter 'titel'");
      expect(message).toContain("title");
    });

    it("requires the per-action parameters", () => {
      expect(explainInvalidCall(manageMilestonesTool, { action: "update" })).toContain(
        "Missing required parameter 'milestoneId'"
      );
      expect(explainInvalidCall(manageMilestonesTool, { action: "create" })).toContain(
        "Missing required parameter 'title'"
      );
    });

    it("refuses a title sort the API cannot order by", () => {
      expect(manageMilestonesTool.schema.safeParse({ action: "list", sort: "title" }).success).toBe(
        false
      );
    });
  });
});
