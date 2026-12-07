import { describe, expect, it, vi } from "vitest";
import {
  type DecomposeEffects,
  TaskDecompositionService,
} from "../../../services/agent/TaskDecompositionService";

const subtasks = [
  { title: "Schema", description: "Add the table", acceptanceCriteria: "Migration runs" },
  { title: "API", description: "Expose it" },
  { title: "UI", description: "Show it" },
];

function effects(over: Partial<DecomposeEffects> = {}) {
  let next = 100;
  const fx: DecomposeEffects = {
    getParent: vi.fn(async () => ({ title: "Add login", labels: ["feature"] })),
    createSubIssue: vi.fn(async ({ title }) => {
      next += 1;
      return { number: next, title, nodeId: `I_${next}` };
    }),
    linkSubIssue: vi.fn(async () => {}),
    addToProject: vi.fn(async () => {}),
    commentOnParent: vi.fn(async () => {}),
    ...over,
  };
  return fx;
}

const run = (fx: DecomposeEffects, over = {}) =>
  new TaskDecompositionService(fx, () => new Date("2026-12-07T00:00:00Z")).decompose({
    parentIssue: 42,
    projectId: "PVT_1",
    subtasks,
    ...over,
  });

describe("TaskDecompositionService", () => {
  it("creates, links and adds every subtask, then comments on the parent once", async () => {
    const fx = effects();

    const result = await run(fx);

    expect(result.failures).toEqual([]);
    expect(result.created.map((c) => [c.number, c.linkedAsSubIssue, c.addedToProject])).toEqual([
      [101, true, true],
      [102, true, true],
      [103, true, true],
    ]);
    expect(fx.commentOnParent).toHaveBeenCalledTimes(1);
    const body = (fx.createSubIssue as ReturnType<typeof vi.fn>).mock.calls[0][0].body as string;
    expect(body).toContain("**Parent task:** #42 — Add login");
    expect(body).toContain("- [ ] Migration runs");
  });

  it("one subtask failing to be created does not stop the others and is reported against that subtask", async () => {
    const fx = effects();
    (fx.createSubIssue as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("422 validation failed");
    });

    const result = await run(fx);

    expect(result.created.map((c) => c.title)).toEqual(["API", "UI"]);
    expect(result.failures).toEqual([
      { target: "Schema", reason: "issue not created: 422 validation failed" },
    ]);
  });

  it("a created issue that could not be linked or added to the project is a failure, never a silent success", async () => {
    const fx = effects({
      linkSubIssue: vi.fn(async () => {
        throw new Error("sub-issues API disabled");
      }),
      addToProject: vi.fn(async () => {
        throw new Error("not a project member");
      }),
    });

    const result = await run(fx, { subtasks: [subtasks[0]] });

    expect(result.created).toEqual([
      { number: 101, title: "Schema", linkedAsSubIssue: false, addedToProject: false },
    ]);
    expect(result.failures.map((f) => f.target)).toEqual(["#101", "#101"]);
    expect(result.failures[0].reason).toMatch(
      /not linked as a sub-issue of #42: sub-issues API disabled/
    );
    expect(result.failures[1].reason).toMatch(/not added to project PVT_1: not a project member/);
  });

  it("a failed parent comment is reported even though every subtask exists", async () => {
    const fx = effects({
      commentOnParent: vi.fn(async () => {
        throw new Error("403");
      }),
    });

    const result = await run(fx);

    expect(result.created).toHaveLength(3);
    expect(result.failures).toEqual([
      { target: "#42", reason: "subtasks created but the parent comment failed: 403" },
    ]);
  });

  it("a dry run writes nothing and lists the titles it would create", async () => {
    const fx = effects();

    const result = await run(fx, { dryRun: true });

    expect(result).toMatchObject({
      dryRun: true,
      planned: ["Schema", "API", "UI"],
      created: [],
      failures: [],
    });
    expect(fx.createSubIssue).not.toHaveBeenCalled();
    expect(fx.commentOnParent).not.toHaveBeenCalled();
  });
});
