import { describe, expect, it, vi } from "vitest";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { createConvergeEffects } from "../../../services/agent/ConvergenceEffects";

interface Posted {
  number: number;
  node_id: string;
  body: string;
  title: string;
  state: "open" | "closed";
}

/** A repository that keeps what was created, like GitHub does between two convergence runs. */
function repository() {
  const issues: Posted[] = [];
  const edges: Array<{ issue: string; blocker: string }> = [];
  const create = vi.fn(async (params: { title: string; body: string }) => {
    const issue: Posted = {
      number: 100 + issues.length,
      node_id: `node-${100 + issues.length}`,
      body: params.body,
      title: params.title,
      state: "open",
    };
    issues.unshift(issue);
    return { data: issue };
  });
  const factory = {
    getConfig: () => ({ owner: "o", repo: "r" }),
    getOctokit: () => ({
      rest: {
        issues: {
          create,
          listForRepo: async (params: { state: string }) => ({
            data: issues.filter((i) => i.state === params.state),
          }),
        },
      },
    }),
    createIssueRepository: () => ({
      listBlockers: async (issue: string) =>
        edges
          .filter((e) => e.issue === issue)
          .map((e) => ({ blockingIssueNumber: Number(e.blocker) })),
      addBlocker: async (issue: string, blocker: string) => {
        edges.push({ issue, blocker });
      },
    }),
  } as unknown as GitHubRepositoryFactory;
  return { factory, issues, edges, create };
}

const parent = { number: 7, title: "Login", labels: ["ai-generated"] };
const findings = ["2 test(s) failing"];

function effectsOn(factory: GitHubRepositoryFactory) {
  return createConvergeEffects({
    factory,
    store: {} as never,
    checkoutService: {} as never,
    addToProject: async () => {},
  });
}

describe("converge_project Fix subtask", () => {
  it("two runs create one Fix subtask, and the parent is blocked by it", async () => {
    const repo = repository();

    const first = await effectsOn(repo.factory).createFixSubtask(parent, findings);
    const second = await effectsOn(repo.factory).createFixSubtask(parent, findings);

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ number: 100, reused: false });
    expect(second).toMatchObject({ number: 100, reused: true });
    expect(repo.edges).toEqual([{ issue: "7", blocker: "100" }]);
  });

  it("a Fix subtask that was closed since is not reused: the parent failed again and needs a new one", async () => {
    const repo = repository();
    await effectsOn(repo.factory).createFixSubtask(parent, findings);
    for (const issue of repo.issues) issue.state = "closed";

    const again = await effectsOn(repo.factory).createFixSubtask(parent, findings);

    expect(again).toMatchObject({ number: 101, reused: false });
  });

  it("another parent's Fix subtask is never reused", async () => {
    const repo = repository();
    await effectsOn(repo.factory).createFixSubtask(parent, findings);

    const other = await effectsOn(repo.factory).createFixSubtask(
      { ...parent, number: 8 },
      findings
    );

    expect(other).toMatchObject({ number: 101, reused: false });
  });
});
