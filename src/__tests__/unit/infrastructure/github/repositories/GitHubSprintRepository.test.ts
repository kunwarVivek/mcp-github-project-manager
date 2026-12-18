import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationError, ValidationError } from "../../../../../domain/errors";
import { ResourceNotFoundError } from "../../../../../domain/resource-types";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import {
  findIterationOverlap,
  GitHubSprintRepository,
  nextIterationStart,
} from "../../../../../infrastructure/github/repositories/GitHubSprintRepository";
import { asOctokit } from "../../../../helpers/mockTypes";

/**
 * GitHub keeps ONE iteration per start date. An iteration that overlaps an
 * existing one is silently dropped by the API - the mutation succeeds, the
 * response does not contain the new iteration, and the caller gets
 * "Iteration X was not found after creation".
 *
 * This was found by running the live-API E2E suite for the first time: the
 * second sprint of a project always failed, the first one worked.
 */
describe("nextIterationStart", () => {
  // The function clamps to today (GitHub drops an iteration that starts in the
  // past), so the fixed dates below are only meaningful against a fixed clock.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the requested start when the field has no iterations", () => {
    const start = nextIterationStart("2026-10-21T00:00:00.000Z", []);
    expect(start.toISOString().slice(0, 10)).toBe("2026-10-21");
  });

  it("starts after the last iteration when the requested start overlaps it", () => {
    const start = nextIterationStart("2026-10-21T00:00:00.000Z", [
      { startDate: "2026-10-21", duration: 14 },
    ]);
    // The existing iteration runs 2026-10-21 .. 2026-11-04.
    expect(start.toISOString().slice(0, 10)).toBe("2026-11-04");
  });

  it("keeps a later requested start", () => {
    const start = nextIterationStart("2026-12-01T00:00:00.000Z", [
      { startDate: "2026-10-21", duration: 14 },
    ]);
    expect(start.toISOString().slice(0, 10)).toBe("2026-12-01");
  });

  it("accounts for every existing iteration, not just the first", () => {
    const start = nextIterationStart("2026-10-21T00:00:00.000Z", [
      { startDate: "2026-10-21", duration: 14 },
      { startDate: "2026-11-04", duration: 14 },
    ]);
    expect(start.toISOString().slice(0, 10)).toBe("2026-11-18");
  });

  it("never starts in the past - GitHub silently drops such an iteration", () => {
    // Verified against the live API: an iteration whose start date is before
    // today comes back as an empty list, and the caller gets
    // "Iteration X was not found after creation".
    const start = nextIterationStart("2020-01-01T00:00:00.000Z", []);
    const today = new Date();
    const todayUtc = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
    );
    expect(start.getTime()).toBe(todayUtc.getTime());
  });

  it("ignores the time of day", () => {
    const start = nextIterationStart("2026-10-21T17:45:12.345Z", []);
    expect(start.toISOString().slice(0, 10)).toBe("2026-10-21");
  });
});

describe("findIterationOverlap", () => {
  const it14 = (id: string, startDate: string) => ({ id, title: id, startDate, duration: 14 });

  it("treats back-to-back iterations as non-overlapping", () => {
    expect(findIterationOverlap([it14("a", "2026-10-01"), it14("b", "2026-10-15")])).toBeNull();
  });

  it("reports the overlapping pair", () => {
    const pair = findIterationOverlap([it14("a", "2026-10-01"), it14("b", "2026-10-14")]);
    expect(pair?.map((i) => i.id)).toEqual(["a", "b"]);
  });
});

describe("GitHubSprintRepository", () => {
  interface Iter {
    id: string;
    title: string;
    startDate: string;
    duration: number;
  }
  interface FakeItem {
    id: string;
    issueId: string;
    number: number;
    state: string;
    iterationId: string | null;
    /** `owner/repo` of the issue; defaults to the configured repository. */
    repo?: string;
  }

  const iter = (id: string, startDate: string, duration = 14): Iter => ({
    id,
    title: `Sprint ${id}`,
    startDate,
    duration,
  });

  /**
   * In-memory GitHub: several projects, each with an iteration field and
   * items. Only the GraphQL boundary is faked; mutations change the state the
   * next query reads, like the real API.
   */
  function makeGitHub(
    projects: Record<string, { iterations: Iter[]; items: FakeItem[] }>,
    options: { pageSize?: number; issueRead?: () => Promise<unknown> } = {}
  ) {
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const issueNodes: Record<number, string> = { 7: "I_7", 8: "I_8", 9: "I_9" };
    let minted = 0;
    const pageSize = options.pageSize ?? 100;

    const graphql = vi.fn(
      async (query: string, variables: Record<string, unknown> = {}): Promise<unknown> => {
        calls.push({ query, variables });
        const input = variables.input as Record<string, unknown> | undefined;

        if (query.includes("NodeRepositories")) {
          return {
            nodes: (variables.ids as string[]).map((id) => ({
              id,
              repository: { nameWithOwner: "test-owner/test-repo" },
            })),
          };
        }
        if (query.includes("issue(number: $number)") && options.issueRead) {
          return options.issueRead();
        }
        if (query.includes("GetIssueNodeId")) {
          const id = issueNodes[variables.number as number];
          return { repository: { issue: id ? { id } : null } };
        }
        if (query.includes("sprintValue")) {
          const project = projects[variables.projectId as string];
          const offset = Number(variables.after ?? 0);
          const page = project.items.slice(offset, offset + pageSize);
          const next = offset + pageSize;
          return {
            node: {
              items: {
                pageInfo: {
                  hasNextPage: next < project.items.length,
                  endCursor: String(next),
                },
                nodes: page.map((item) => ({
                  id: item.id,
                  content: {
                    id: item.issueId,
                    number: item.number,
                    state: item.state,
                    repository: { nameWithOwner: item.repo ?? "test-owner/test-repo" },
                  },
                  sprintValue: item.iterationId ? { iterationId: item.iterationId } : null,
                })),
              },
            },
          };
        }
        if (query.includes("fields(first: 100)")) {
          const project = projects[variables.id as string];
          if (!project) return { node: null };
          return {
            node: {
              id: variables.id,
              fields: {
                nodes: [
                  { id: "F_other", name: "Status" },
                  {
                    id: `F_${variables.id}`,
                    name: "Sprint",
                    configuration: { iterations: project.iterations },
                  },
                ],
              },
            },
          };
        }
        if (query.includes("updateProjectV2Field")) {
          const fieldId = input?.fieldId as string;
          const projectId = fieldId.replace("F_", "");
          const config = input?.iterationConfiguration as { iterations: Iter[] };
          projects[projectId].iterations = config.iterations.map((i) => ({
            ...i,
            id: i.id || `minted${++minted}`,
          }));
          return {
            updateProjectV2Field: {
              projectV2Field: { configuration: { iterations: projects[projectId].iterations } },
            },
          };
        }
        if (query.includes("addProjectV2ItemById")) {
          const project = projects[input?.projectId as string];
          const number = Number(
            Object.entries(issueNodes).find(([, id]) => id === input?.contentId)?.[0]
          );
          const item: FakeItem = {
            id: `PVTI_new${number}`,
            issueId: input?.contentId as string,
            number,
            state: "OPEN",
            iterationId: null,
          };
          project.items.push(item);
          return {
            addProjectV2ItemById: {
              item: {
                id: item.id,
                content: {
                  id: item.issueId,
                  number: item.number,
                  state: item.state,
                  repository: { nameWithOwner: "test-owner/test-repo" },
                },
              },
            },
          };
        }
        if (query.includes("updateProjectV2ItemFieldValue")) {
          const project = projects[input?.projectId as string];
          const item = project.items.find((i) => i.id === input?.itemId);
          if (item)
            item.iterationId =
              (input?.value as { iterationId: string } | undefined)?.iterationId ?? null;
          return { updateProjectV2ItemFieldValue: { projectV2Item: { id: input?.itemId } } };
        }
        if (query.includes("clearProjectV2ItemFieldValue")) {
          const project = projects[input?.projectId as string];
          const item = project.items.find((i) => i.id === input?.itemId);
          if (item) item.iterationId = null;
          return { clearProjectV2ItemFieldValue: { projectV2Item: { id: input?.itemId } } };
        }
        throw new Error(`unexpected query: ${query.slice(0, 80)}`);
      }
    );

    const repository = new GitHubSprintRepository(
      asOctokit({ graphql }),
      new GitHubConfig("test-owner", "test-repo")
    );
    return { repository, graphql, calls, projects };
  }

  const item = (n: number, iterationId: string | null, state = "OPEN"): FakeItem => ({
    id: `PVTI_${n}`,
    issueId: `I_${n}`,
    number: n,
    state,
    iterationId,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("project scoping", () => {
    it("reads the project the caller names, not another project of the repo", async () => {
      const { repository } = makeGitHub({
        PVT_old: { iterations: [iter("old1", "2026-10-01")], items: [] },
        PVT_new: { iterations: [iter("new1", "2026-11-01")], items: [] },
      });

      expect((await repository.findAll(undefined, "PVT_old")).map((s) => s.id)).toEqual(["old1"]);
      expect((await repository.findAll(undefined, "PVT_new")).map((s) => s.id)).toEqual(["new1"]);
      expect(await repository.findById("new1", "PVT_old")).toBeNull();
    });

    it("refuses to guess a project when none is given", async () => {
      const { repository, graphql } = makeGitHub({});

      await expect(repository.findAll()).rejects.toBeInstanceOf(ValidationError);
      await expect(repository.addIssues("x", ["7"])).rejects.toBeInstanceOf(ValidationError);
      expect(graphql).not.toHaveBeenCalled();
    });

    it("throws not-found for an unknown project", async () => {
      const { repository } = makeGitHub({});
      await expect(repository.findAll(undefined, "PVT_nope")).rejects.toBeInstanceOf(
        ResourceNotFoundError
      );
    });
  });

  describe("sprint issues", () => {
    it("lists the issues whose item holds the iteration, across pages", async () => {
      const items = Array.from({ length: 5 }, (_, n) => item(n + 1, n % 2 === 0 ? "a1" : "b2"));
      const { repository } = makeGitHub(
        {
          PVT_1: { iterations: [iter("a1", "2026-10-01"), iter("b2", "2026-10-15")], items },
        },
        { pageSize: 2 }
      );

      expect((await repository.findById("a1", "PVT_1"))?.issues).toEqual(["1", "3", "5"]);
      expect((await repository.findById("b2", "PVT_1"))?.issues).toEqual(["2", "4"]);
    });

    it("exposes totals inputs: items with their GitHub state", async () => {
      const { repository } = makeGitHub({
        PVT_1: {
          iterations: [iter("a1", "2026-10-01")],
          items: [item(1, "a1", "CLOSED"), item(2, "a1"), item(3, null)],
        },
      });

      const { items } = await repository.getSprintItems("a1", "PVT_1");

      expect(items.map((i) => [i.issueNumber, i.state])).toEqual([
        [1, "CLOSED"],
        [2, "OPEN"],
      ]);
    });
  });

  describe("board scan cap", () => {
    const bigBoard = () =>
      Array.from({ length: 2100 }, (_, n) => item(n + 1, n % 2 === 0 ? "a1" : null));

    it("stops reading the board at the cap and says so instead of scanning unbounded", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: bigBoard() },
      });

      const result = await repository.getSprintItems("a1", "PVT_1");

      expect(result.truncated).toBe(true);
      expect(calls.filter((c) => c.query.includes("sprintValue"))).toHaveLength(20);
      expect(result.items.every((i) => i.issueNumber <= 2000)).toBe(true);
    });

    it("explains a removal that cannot be found because the board was truncated", async () => {
      const { repository } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: bigBoard() },
      });

      const outcome = await repository.removeIssues("a1", ["2100"], "PVT_1");

      expect(outcome.truncated).toBe(true);
      expect(outcome.failed[0].reason).toMatch(/board is larger/);
    });

    it("does not flag a board under the cap", async () => {
      const { repository } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(1, "a1")] },
      });

      expect((await repository.getSprintItems("a1", "PVT_1")).truncated).toBe(false);
    });
  });

  describe("getIssues", () => {
    it("reads sprint issues with bounded concurrency", async () => {
      let inFlight = 0;
      let peak = 0;
      const { repository } = makeGitHub(
        {
          PVT_1: {
            iterations: [iter("a1", "2026-10-01")],
            items: Array.from({ length: 20 }, (_, n) => item(n + 1, "a1")),
          },
        },
        {
          issueRead: async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await Promise.resolve();
            await Promise.resolve();
            inFlight--;
            return { repository: { issue: null } };
          },
        }
      );

      await repository.getIssues("a1", "PVT_1");

      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(5);
    });
  });

  describe("addIssues", () => {
    it("sets the iteration value on an item already in the project", async () => {
      const { repository, projects } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(7, null)] },
      });

      const outcome = await repository.addIssues("a1", ["7"], "PVT_1");

      expect(outcome).toEqual({ succeeded: ["7"], failed: [] });
      expect(projects.PVT_1.items[0].iterationId).toBe("a1");
    });

    it("picks the scoped repo's item for a bare number on a multi-repo board", async () => {
      const other = { ...item(5, null), id: "PVTI_a", issueId: "I_a5", repo: "test-owner/other" };
      const scoped = { ...item(5, null), id: "PVTI_b", issueId: "I_b5" };
      const { repository, calls, projects } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [other, scoped] },
      });

      const outcome = await repository.addIssues("a1", ["5"], "PVT_1");

      expect(outcome.failed).toEqual([]);
      const sets = calls.filter((c) => c.query.includes("updateProjectV2ItemFieldValue"));
      expect(sets.map((c) => (c.variables.input as { itemId: string }).itemId)).toEqual(["PVTI_b"]);
      expect(projects.PVT_1.items.map((i) => i.iterationId)).toEqual([null, "a1"]);
    });

    it("removes and lists only the scoped repo's item for a bare number", async () => {
      const other = { ...item(5, "a1"), id: "PVTI_a", issueId: "I_a5", repo: "test-owner/other" };
      const scoped = { ...item(5, "a1"), id: "PVTI_b", issueId: "I_b5" };
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [other, scoped] },
      });

      expect((await repository.getSprintItems("a1", "PVT_1")).items.map((i) => i.itemId)).toEqual([
        "PVTI_b",
      ]);
      await repository.removeIssues("a1", ["5"], "PVT_1");
      const clears = calls.filter((c) => c.query.includes("clearProjectV2ItemFieldValue"));
      expect(clears.map((c) => (c.variables.input as { itemId: string }).itemId)).toEqual([
        "PVTI_b",
      ]);
    });

    it("adds a missing issue to the project first, by number or by node id", async () => {
      const { repository, projects } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [] },
      });

      const outcome = await repository.addIssues("a1", ["7", "I_8"], "PVT_1");

      expect(outcome.failed).toEqual([]);
      expect(projects.PVT_1.items.map((i) => [i.number, i.iterationId])).toEqual([
        [7, "a1"],
        [8, "a1"],
      ]);
    });

    it("loads the board once for a single add and answers from that scan", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(1, "a1")] },
      });

      const sprint = await repository.addIssue("a1", "7", "PVT_1");

      expect(calls.filter((c) => c.query.includes("sprintValue"))).toHaveLength(1);
      expect(sprint.issues).toEqual(["1", "7"]);
    });

    it("loads the board once for a single removal too", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(1, "a1"), item(2, "a1")] },
      });

      const sprint = await repository.removeIssue("a1", "1", "PVT_1");

      expect(calls.filter((c) => c.query.includes("sprintValue"))).toHaveLength(1);
      expect(sprint.issues).toEqual(["2"]);
    });

    it("refuses a node id of a repository outside the allow-list before adding it", async () => {
      const { repository, calls, graphql } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [] },
      });
      const base = graphql.getMockImplementation();
      graphql.mockImplementation(async (query: string, variables?: Record<string, unknown>) =>
        query.includes("NodeRepositories")
          ? { nodes: [{ id: "I_evil", repository: { nameWithOwner: "evil/secrets" } }] }
          : base?.(query, variables)
      );

      await expect(repository.addIssues("a1", ["I_evil"], "PVT_1")).rejects.toThrow(/not allowed/);
      expect(calls.filter((c) => c.query.includes("addProjectV2ItemById"))).toHaveLength(0);
    });

    it("reports a per-issue failure and still assigns the others", async () => {
      const { repository, projects } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(7, null)] },
      });

      const outcome = await repository.addIssues("a1", ["404", "7"], "PVT_1");

      expect(outcome.succeeded).toEqual(["7"]);
      expect(outcome.failed).toHaveLength(1);
      expect(outcome.failed[0].issue).toBe("404");
      expect(outcome.failed[0].reason).toMatch(/not found/);
      expect(projects.PVT_1.items[0].iterationId).toBe("a1");
    });

    it("is idempotent: an issue already in the sprint sends no mutation", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [item(7, "a1")] },
      });

      const outcome = await repository.addIssues("a1", ["7"], "PVT_1");

      expect(outcome.succeeded).toEqual(["7"]);
      expect(calls.some((c) => c.query.includes("updateProjectV2ItemFieldValue"))).toBe(false);
    });

    it("throws not-found for an iteration of another project", async () => {
      const { repository } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [] },
        PVT_2: { iterations: [iter("z9", "2026-10-01")], items: [] },
      });

      await expect(repository.addIssues("z9", ["7"], "PVT_1")).rejects.toBeInstanceOf(
        ResourceNotFoundError
      );
    });
  });

  describe("removeIssues", () => {
    it("clears the iteration value so the issue leaves the sprint", async () => {
      const { repository, projects } = makeGitHub({
        PVT_1: {
          iterations: [iter("a1", "2026-10-01")],
          items: [item(7, "a1"), item(8, "a1")],
        },
      });

      const outcome = await repository.removeIssues("a1", ["7"], "PVT_1");

      expect(outcome).toEqual({ succeeded: ["7"], failed: [] });
      expect(projects.PVT_1.items.map((i) => i.iterationId)).toEqual([null, "a1"]);
    });

    it("fails an issue that is not in this sprint instead of reporting success", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: {
          iterations: [iter("a1", "2026-10-01"), iter("b2", "2026-10-15")],
          items: [item(7, "b2")],
        },
      });

      const outcome = await repository.removeIssues("a1", ["7", "9"], "PVT_1");

      expect(outcome.succeeded).toEqual([]);
      expect(outcome.failed.map((f) => f.issue)).toEqual(["7", "9"]);
      expect(calls.some((c) => c.query.includes("clearProjectV2ItemFieldValue"))).toBe(false);
    });
  });

  describe("update", () => {
    const twoSprints = () =>
      makeGitHub({
        PVT_1: {
          iterations: [iter("a1", "2026-10-01"), iter("b2", "2026-10-15")],
          items: [item(7, "a1")],
        },
      });

    it("persists title and dates and keeps every iteration id stable", async () => {
      const { repository, projects } = twoSprints();

      const sprint = await repository.update(
        "b2",
        { title: "Renamed", startDate: "2026-10-20", endDate: "2026-11-02" },
        "PVT_1"
      );

      expect(projects.PVT_1.iterations).toEqual([
        iter("a1", "2026-10-01"),
        { id: "b2", title: "Renamed", startDate: "2026-10-20", duration: 14 },
      ]);
      expect(sprint.id).toBe("b2");
      expect(sprint.title).toBe("Renamed");
      expect(sprint.projectId).toBe("PVT_1");
    });

    it("update takes endDate as the last day too, and refuses an end before the start", async () => {
      const { repository, projects } = twoSprints();

      const sprint = await repository.update("b2", { endDate: "2026-10-28" }, "PVT_1");

      expect(projects.PVT_1.iterations[1].duration).toBe(14);
      expect(sprint.endDate.slice(0, 10)).toBe("2026-10-28");
      await expect(
        repository.update("b2", { endDate: "2026-10-14" }, "PVT_1")
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("rejects dates that overlap another iteration instead of letting GitHub drop it", async () => {
      const { repository, projects } = twoSprints();

      await expect(repository.update("b2", { startDate: "2026-10-10" }, "PVT_1")).rejects.toThrow(
        /overlaps/
      );
      expect(projects.PVT_1.iterations[1].startDate).toBe("2026-10-15");
    });

    it("throws when GitHub did not store the change", async () => {
      const { repository, graphql } = twoSprints();
      const real = graphql.getMockImplementation();
      graphql.mockImplementation(async (query: string, variables: Record<string, unknown> = {}) => {
        if (query.includes("updateProjectV2Field")) {
          return {
            updateProjectV2Field: {
              projectV2Field: { configuration: { iterations: [iter("a1", "2026-10-01")] } },
            },
          };
        }
        return real?.(query, variables);
      });

      await expect(repository.update("b2", { title: "X" }, "PVT_1")).rejects.toBeInstanceOf(
        IntegrationError
      );
    });

    it("rejects a status that contradicts the dates and a description, which GitHub cannot store", async () => {
      const { repository, calls } = twoSprints();

      await expect(
        repository.update("b2", { status: "completed" as never }, "PVT_1")
      ).rejects.toThrow(/derived from its dates/);
      await expect(
        repository.update("b2", { description: "goal" }, "PVT_1")
      ).rejects.toBeInstanceOf(ValidationError);
      expect(calls.some((c) => c.query.includes("updateProjectV2Field"))).toBe(false);
    });

    it("never answers placeholder text as the goal: an iteration carries no description", async () => {
      const { repository } = twoSprints();

      const byId = await repository.findById("b2", "PVT_1");
      const all = await repository.findAll(undefined, "PVT_1");

      expect(byId?.description).toBe("");
      expect(all.map((s) => s.description)).toEqual(all.map(() => ""));
    });

    it("replaces sprint membership with the issues list", async () => {
      const { repository, projects } = makeGitHub({
        PVT_1: {
          iterations: [iter("a1", "2026-10-01")],
          items: [item(7, "a1"), item(8, null)],
        },
      });

      const sprint = await repository.update("a1", { issues: ["8"] }, "PVT_1");

      expect(projects.PVT_1.items.map((i) => i.iterationId)).toEqual([null, "a1"]);
      expect(sprint.issues).toEqual(["8"]);
    });
  });

  describe("create", () => {
    it("creates in the named project and returns the minted iteration", async () => {
      const { repository, projects } = makeGitHub({
        PVT_old: { iterations: [], items: [] },
        PVT_new: { iterations: [iter("n1", "2026-10-01")], items: [] },
      });

      const sprint = await repository.create({
        title: "Sprint X",
        description: "",
        startDate: "2026-10-01",
        endDate: "2026-10-15",
        projectId: "PVT_old",
      });

      expect(sprint.projectId).toBe("PVT_old");
      expect(projects.PVT_old.iterations.map((i) => i.title)).toEqual(["Sprint X"]);
      expect(projects.PVT_new.iterations).toHaveLength(1);
    });

    const input = (title: string, startDate: string, endDate: string) => ({
      title,
      description: "",
      startDate,
      endDate,
      projectId: "PVT_1",
    });

    it("endDate is the last day: a sprint from Dec 17 to Dec 30 lasts 14 days and reads back as Dec 30", async () => {
      const { repository, projects } = makeGitHub({ PVT_1: { iterations: [], items: [] } });
      vi.setSystemTime(new Date("2026-12-17T08:00:00.000Z"));

      const created = await repository.create(input("S", "2026-12-17", "2026-12-30"));

      expect(projects.PVT_1.iterations[0]).toMatchObject({ startDate: "2026-12-17", duration: 14 });
      expect(created.endDate.slice(0, 10)).toBe("2026-12-30");
      const read = await repository.findById(created.id, "PVT_1");
      expect(read?.endDate).toBe(created.endDate);
    });

    it("a one-day sprint ends the day it starts; an end before the start is refused", async () => {
      const { repository, projects } = makeGitHub({ PVT_1: { iterations: [], items: [] } });

      const one = await repository.create(input("One", "2026-10-05", "2026-10-05"));

      expect(projects.PVT_1.iterations[0].duration).toBe(1);
      expect(one.endDate.slice(0, 10)).toBe("2026-10-05");
      await expect(
        repository.create(input("Back", "2026-10-10", "2026-10-09"))
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("back-to-back sprints leave no day outside every sprint, and the current sprint follows the day", async () => {
      const { repository } = makeGitHub({ PVT_1: { iterations: [], items: [] } });
      const first = await repository.create(input("A", "2026-10-01", "2026-10-14"));
      const second = await repository.create(input("B", "2026-10-15", "2026-10-28"));
      expect(second.startDate.slice(0, 10)).toBe("2026-10-15");

      const currentAt = async (iso: string) => {
        vi.setSystemTime(new Date(iso));
        return (await repository.findCurrent("PVT_1"))?.id ?? null;
      };
      expect(await currentAt("2026-10-14T00:00:00.000Z")).toBe(first.id);
      expect(await currentAt("2026-10-14T23:59:59.000Z")).toBe(first.id);
      expect(await currentAt("2026-10-15T00:00:00.000Z")).toBe(second.id);
      expect(await currentAt("2026-10-28T23:59:59.000Z")).toBe(second.id);
      expect(await currentAt("2026-10-29T00:00:00.000Z")).toBeNull();
    });

    it("a sprint is active through its last day and completed the day after", async () => {
      const { repository } = makeGitHub({ PVT_1: { iterations: [], items: [] } });
      await repository.create(input("A", "2026-10-01", "2026-10-14"));
      const statusAt = async (iso: string) => {
        vi.setSystemTime(new Date(iso));
        return (await repository.findAll(undefined, "PVT_1"))[0].status;
      };

      expect(await statusAt("2026-10-14T20:00:00.000Z")).toBe("active");
      expect(await statusAt("2026-10-15T00:00:01.000Z")).toBe("completed");
    });
  });

  describe("delete", () => {
    it("rewrites the iteration field without the deleted iteration, keeping the others' ids", async () => {
      const { repository, graphql } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01"), iter("b2", "2026-10-15")], items: [] },
      });

      await repository.delete("b2", "PVT_1");

      const call = graphql.mock.calls.find(([query]) => query.includes("updateProjectV2Field"));
      expect(call?.[1]).toMatchObject({
        input: {
          fieldId: "F_PVT_1",
          iterationConfiguration: {
            startDate: "2026-10-01",
            duration: 14,
            iterations: [{ id: "a1", title: "Sprint a1", startDate: "2026-10-01", duration: 14 }],
          },
        },
      });
    });

    it("throws when GitHub still lists the iteration after the update", async () => {
      const { repository, graphql } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [] },
      });
      const real = graphql.getMockImplementation();
      graphql.mockImplementation(async (query: string, variables: Record<string, unknown> = {}) => {
        if (query.includes("updateProjectV2Field")) {
          return {
            updateProjectV2Field: {
              projectV2Field: { configuration: { iterations: [iter("a1", "2026-10-01")] } },
            },
          };
        }
        return real?.(query, variables);
      });

      await expect(repository.delete("a1", "PVT_1")).rejects.toBeInstanceOf(IntegrationError);
    });

    it("throws not-found and sends no mutation for an unknown iteration", async () => {
      const { repository, calls } = makeGitHub({
        PVT_1: { iterations: [iter("a1", "2026-10-01")], items: [] },
      });

      await expect(repository.delete("zzz", "PVT_1")).rejects.toBeInstanceOf(ResourceNotFoundError);
      expect(calls.some((c) => c.query.includes("updateProjectV2Field"))).toBe(false);
    });
  });
});
