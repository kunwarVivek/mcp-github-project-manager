import { describe, expect, it, vi } from "vitest";
import type { Issue } from "../../../domain/types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import {
  fingerprintOf,
  IdempotencyConflictError,
  IdempotencyStore,
} from "../../../infrastructure/idempotency/IdempotencyStore";
import { IssueService } from "../../../services/IssueService";

/** A repository that remembers issues the way GitHub does: they outlive any in-process state. */
function githubWith(issues: Array<{ number: number; body: string }> = []) {
  const stored = [...issues];
  const create = vi.fn(async (data: { title: string; description: string }) => {
    const number = stored.length + 1;
    stored.unshift({ number, body: data.description });
    return { id: `node-${number}`, number, title: data.title, labels: [] } as unknown as Issue;
  });
  const factory = {
    getOctokit: () => ({
      rest: {
        issues: {
          listForRepo: async () => ({
            data: stored.map((issue) => ({ number: issue.number, body: issue.body })),
          }),
        },
      },
    }),
    getConfig: () => ({ owner: "o", repo: "r" }),
    createIssueRepository: () => ({
      create,
      findById: async (id: string) =>
        ({
          id: `node-${id}`,
          number: Number(id),
          title: "Add login",
          labels: [],
        }) as unknown as Issue,
    }),
  } as unknown as GitHubRepositoryFactory;
  return { service: new IssueService(factory), create, stored };
}

const args = { title: "Add login", description: "Users can log in" };
const fingerprint = fingerprintOf("manage_issues", "create", args);

describe("idempotent issue create survives a restart", () => {
  it("a key reused after the in-memory store was reset finds the existing issue instead of creating a duplicate", async () => {
    const { service, create } = githubWith();

    const first = await new IdempotencyStore().run("key-1", fingerprint, () =>
      service.createIssueWithOutcome(args)
    );
    // The process restarted: a brand new store knows nothing.
    const retry = await new IdempotencyStore().run("key-1", fingerprint, () =>
      service.createIssueWithOutcome(args)
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.value?.issue.number).toBe(first.value?.issue.number);
  });

  it("hides the key in the issue body and never writes the raw key", async () => {
    const { service, stored } = githubWith();

    await new IdempotencyStore().run("secret-key-123", fingerprint, () =>
      service.createIssueWithOutcome(args)
    );

    expect(stored[0]?.body).toContain("<!-- mcp-idempotency:v1 ");
    expect(stored[0]?.body).not.toContain("secret-key-123");
  });

  it("the same key on a different request after a restart is a conflict, not a replay", async () => {
    const { service } = githubWith();
    await new IdempotencyStore().run("key-1", fingerprint, () =>
      service.createIssueWithOutcome(args)
    );
    const other = { title: "Add logout", description: "Users can log out" };

    await expect(
      new IdempotencyStore().run("key-1", fingerprintOf("manage_issues", "create", other), () =>
        service.createIssueWithOutcome(other)
      )
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it("a create without a key is untouched: no marker, no lookup", async () => {
    const { service, create } = githubWith();

    await service.createIssueWithOutcome(args);
    await service.createIssueWithOutcome(args);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0].description).toBe("Users can log in");
  });
});
