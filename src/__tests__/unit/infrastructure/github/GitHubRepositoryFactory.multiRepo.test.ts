import { describe, expect, it, vi } from "vitest";
import { GitHubRepositoryFactory } from "../../../../infrastructure/github/GitHubRepositoryFactory";
import { RepoNotAllowedError } from "../../../../infrastructure/github/RepoNotAllowedError";
import { createRepoScopedMemo } from "../../../../infrastructure/github/RepoScopedMemo";
import { tokenAuth } from "../../../helpers/githubAuth";

const make = (allow?: string[]) =>
  GitHubRepositoryFactory.fromAuth(tokenAuth("pat"), "acme", "main", { repoAllowList: allow });

describe("GitHubRepositoryFactory.forRepo", () => {
  it("keeps the configured repository when none (or the default) is named", () => {
    const f = make();
    expect(f.forRepo()).toBe(f);
    expect(f.forRepo({ owner: "ACME", repo: "Main" })).toBe(f);
  });

  it("targets an allowed second repo, sharing the rate-limit budget and memoized", () => {
    const f = make(["acme/other"]);
    const other = f.forRepo({ owner: "acme", repo: "other" });
    expect(other.getConfig().repo).toBe("other");
    expect(other.createIssueRepository()).toBeDefined();
    expect(other.getRateLimitManager()).toBe(f.getRateLimitManager());
    expect(other.getOctokit()).toBe(f.getOctokit());
    expect(f.forRepo({ owner: "acme", repo: "OTHER" })).toBe(other);
    expect(f.getConfig().repo).toBe("main");
  });

  it("rejects a disallowed repo, naming the allow-list setting", () => {
    const f = make(["acme/other"]);
    expect(() => f.forRepo({ owner: "acme", repo: "secret" })).toThrow(RepoNotAllowedError);
    expect(() => f.forRepo({ owner: "evil", repo: "other" })).toThrow(/GITHUB_REPO_ALLOWLIST/);
  });

  it("only the configured repo is allowed by default", () => {
    expect(() => make().forRepo({ owner: "acme", repo: "other" })).toThrow(RepoNotAllowedError);
  });

  it("owner wildcard admits every repo of that owner only", () => {
    const f = make(["partner/*"]);
    expect(f.forRepo({ owner: "partner", repo: "anything" }).getConfig().owner).toBe("partner");
    expect(() => f.forRepo({ owner: "acme", repo: "other" })).toThrow(RepoNotAllowedError);
  });
});

describe("createRepoScopedMemo", () => {
  const setup = (allow: string[], source = "env") => {
    const build = vi.fn((repo) => ({ repo }));
    const state = { source };
    const get = createRepoScopedMemo({
      defaultRepo: { owner: "acme", repo: "main" },
      allowList: () => allow,
      resolveAuth: () => ({ ...tokenAuth("pat"), source: state.source }) as never,
      build,
    });
    return { get, build, state };
  };

  it("builds one service per repo and reuses it", () => {
    const { get, build } = setup(["acme/other"]);
    const a = get();
    expect(get()).toBe(a);
    const b = get({ owner: "acme", repo: "other" });
    expect(b).not.toBe(a);
    expect(get({ owner: "Acme", repo: "Other" })).toBe(b);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rejects a disallowed repo before building anything", () => {
    const { get, build } = setup([]);
    expect(() => get({ owner: "acme", repo: "other" })).toThrow(RepoNotAllowedError);
    expect(build).not.toHaveBeenCalled();
  });

  it("rebuilds when the credential identity changes", () => {
    const { get, build, state } = setup([]);
    const a = get();
    state.source = "oauth-store";
    expect(get()).not.toBe(a);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
