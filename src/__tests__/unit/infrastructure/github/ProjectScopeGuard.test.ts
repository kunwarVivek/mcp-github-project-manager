import { describe, expect, it, vi } from "vitest";
import {
  ProjectNotAllowedError,
  ProjectScopeGuard,
  projectOwnerLookup,
} from "../../../../infrastructure/github/ProjectScopeGuard";

function guard(owners: Record<string, string | undefined>, allowList: string[] = ["acme/*"]) {
  const lookupOwner = vi.fn(async (id: string) => owners[id]);
  return {
    lookupOwner,
    guard: new ProjectScopeGuard({
      lookupOwner,
      configuredOwner: () => "me",
      allowList: () => allowList,
    }),
  };
}

describe("ProjectScopeGuard", () => {
  it("allows the configured owner and allow-list owners, refuses others naming the allowed owners", async () => {
    const { guard: g } = guard({ P_me: "Me", P_acme: "acme", P_evil: "evil" }, ["acme/api"]);
    await expect(g.assertProject("P_me")).resolves.toBeUndefined();
    await expect(g.assertProject("P_acme")).resolves.toBeUndefined();
    const error = await g.assertProject("P_evil").catch((e) => e);
    expect(error).toBeInstanceOf(ProjectNotAllowedError);
    expect(error).toMatchObject({
      code: "PROJECT_NOT_ALLOWED",
      owner: "evil",
      allowedOwners: ["me", "acme"],
    });
    expect(error.hint).toContain("GITHUB_REPO_ALLOWLIST");
  });

  it("resolves a project's owner once: a second check makes no lookup", async () => {
    const { guard: g, lookupOwner } = guard({ P_acme: "acme" });
    await g.assertProject("P_acme");
    await g.assertProject("P_acme");
    expect(lookupOwner).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed lookup", async () => {
    const lookupOwner = vi
      .fn<(id: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("me");
    const g = new ProjectScopeGuard({
      lookupOwner,
      configuredOwner: () => "me",
      allowList: () => [],
    });
    await expect(g.assertProject("P")).rejects.toThrow("boom");
    await expect(g.assertProject("P")).resolves.toBeUndefined();
  });

  it("leaves an id that is not a project to the executor", async () => {
    const { guard: g } = guard({});
    await expect(g.assertProject("I_issue")).resolves.toBeUndefined();
  });

  it("filters a project page, marking it truncated and dropping the total when something was removed", async () => {
    const { guard: g } = guard({ P1: "me", P2: "evil" });
    const page = (items: { id: string }[]) => ({
      items,
      total: 9,
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary" as const,
    });
    const cut = await g.filterProjects(page([{ id: "P1" }, { id: "P2" }]));
    expect(cut).toMatchObject({ items: [{ id: "P1" }], truncated: true });
    expect(cut).not.toHaveProperty("total");
    const whole = page([{ id: "P1" }]);
    expect(await g.filterProjects(whole)).toBe(whole);
  });

  it("refuses a foreign owner login", () => {
    const { guard: g } = guard({});
    expect(() => g.assertOwner("evil")).toThrow(ProjectNotAllowedError);
    expect(() => g.assertOwner("ACME")).not.toThrow();
  });

  it("projectOwnerLookup reads the owner login from one node(id:) query", async () => {
    const graphql = vi.fn(async () => ({ node: { owner: { login: "acme" } } })) as never;
    expect(await projectOwnerLookup(graphql)("PVT_1")).toBe("acme");
    expect(graphql).toHaveBeenCalledWith(expect.stringContaining("node(id: $id)"), { id: "PVT_1" });
  });
});
