import nock from "nock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoNotAllowedError } from "../../../../../../infrastructure/github/GitHubRepositoryFactory";
import {
  getPMS,
  getRepoFactory,
} from "../../../../../../infrastructure/tools/compound/shared/services";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { agentManageTool } from "../../../../../../infrastructure/tools/compound/tools/agent_manage/schema";
import { agentWorkTool } from "../../../../../../infrastructure/tools/compound/tools/agent_work/schema";
import { executeManageLabels } from "../../../../../../infrastructure/tools/compound/tools/manage_labels/executor";
import { manageLabelsSchema } from "../../../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { systemTool } from "../../../../../../infrastructure/tools/compound/tools/system/schema";

vi.mock("../../../../../../infrastructure/github/auth/resolveGitHubAuth", async () => {
  const { tokenAuth } = await import("../../../../../helpers/githubAuth");
  return { resolveGitHubAuth: () => tokenAuth("pat") };
});

// NODE_ENV=test configures the default repository as test-owner/test-repo.
const labelsOf = (owner: string, repo: string) =>
  nock("https://api.github.com")
    .get(new RegExp(`^/repos/${owner}/${repo}/labels`))
    .reply(200, [{ id: 1, name: `${repo}-label`, color: "ededed", description: "" }]);

const listLabels = (scope: { owner?: string; repo?: string } = {}) =>
  executeManageLabels(manageLabelsSchema.parse({ action: "list", ...scope })) as Promise<{
    items: Array<{ name: string }>;
  }>;

describe("multi-repo tool calls", () => {
  beforeEach(() => {
    process.env.GITHUB_REPO_ALLOWLIST = "acme/other,partner/*";
  });
  afterEach(() => {
    delete process.env.GITHUB_REPO_ALLOWLIST;
    nock.cleanAll();
  });

  it("an allowed owner/repo reaches that repository's REST path, not the configured one", async () => {
    const other = labelsOf("acme", "other");

    const page = await listLabels({ owner: "acme", repo: "other" });

    expect(page.items.map((l) => l.name)).toEqual(["other-label"]);
    expect(other.isDone()).toBe(true);
  });

  it("an owner wildcard admits any repository of that owner", async () => {
    const scope = labelsOf("partner", "anything");

    const page = await listLabels({ owner: "partner", repo: "anything" });

    expect(page.items.map((l) => l.name)).toEqual(["anything-label"]);
    expect(scope.isDone()).toBe(true);
  });

  it("omitted owner and repo hit the configured repository", async () => {
    const configured = labelsOf("test-owner", "test-repo");

    const page = await listLabels();

    expect(page.items.map((l) => l.name)).toEqual(["test-repo-label"]);
    expect(configured.isDone()).toBe(true);
  });

  it("a repository outside the allow-list is refused before any request is made", async () => {
    const request = nock("https://api.github.com").get(/.*/).reply(200, []);

    const refusal = await listLabels({ owner: "evil", repo: "secrets" }).catch((e) => e);

    expect(refusal).toBeInstanceOf(RepoNotAllowedError);
    expect(refusal).toMatchObject({ code: "REPO_NOT_ALLOWED" });
    expect(request.isDone()).toBe(false);
  });

  it("with no allow-list only the configured repository is reachable", async () => {
    delete process.env.GITHUB_REPO_ALLOWLIST;

    await expect(listLabels({ owner: "acme", repo: "other" })).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
    expect(() => getRepoFactory({ owner: "acme", repo: "other" })).toThrow(/GITHUB_REPO_ALLOWLIST/);
  });

  it("services are memoized per repository, so each keeps its own client", () => {
    const configured = getPMS();
    const other = getPMS({ owner: "acme", repo: "other" });

    expect(other).not.toBe(configured);
    expect(getPMS({ owner: "ACME", repo: "Other" })).toBe(other);
    expect(getPMS({ repo: "test-repo" })).toBe(configured);
    expect(getRepoFactory({ owner: "acme", repo: "other" }).getConfig().repo).toBe("other");
    expect(getRepoFactory().getConfig().repo).toBe("test-repo");
  });
});

describe("tools that are single-repository", () => {
  it("agent tools do not accept owner/repo on any action", () => {
    for (const tool of [agentWorkTool, agentManageTool]) {
      for (const spec of tool.specs) {
        const message = explainInvalidCall(tool, {
          action: spec.name,
          owner: "acme",
          repo: "other",
        });
        expect(message, `${tool.name}.${spec.name}`).toMatch(/Unknown parameter 'owner'/);
      }
    }
  });

  it("system no longer offers setup_project_fields (agent_manage.setup_fields is the one home)", () => {
    expect(systemTool.specs.map((s) => s.name)).not.toContain("setup_project_fields");
    expect(agentManageTool.specs.map((s) => s.name)).toContain("setup_fields");
  });

  it("rejects a malformed owner or repository name instead of building a request path", () => {
    expect(manageLabelsSchema.safeParse({ action: "list", owner: "a/b", repo: "r" }).success).toBe(
      false
    );
    expect(manageLabelsSchema.safeParse({ action: "list", owner: "o", repo: ".." }).success).toBe(
      false
    );
  });
});
