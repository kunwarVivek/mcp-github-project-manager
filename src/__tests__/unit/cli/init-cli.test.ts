import { describe, expect, it } from "vitest";
import { parseGitHubRemote, runInitCli } from "../../../cli/init-cli";
import type { GitHubAuthSources } from "../../../infrastructure/github/auth/selectGitHubAuth";
import type { ProjectCandidates } from "../../../services/ops/DoctorService";

const withToken: GitHubAuthSources = {
  hermetic: () => false,
  appCredentials: () => undefined,
  cliToken: () => undefined,
  configuredToken: () => ({ source: "env", read: () => "ghp_SECRETVALUE" }),
  storedOAuth: () => undefined,
  ghTokenSource: () => undefined,
};
const noCredential: GitHubAuthSources = { ...withToken, configuredToken: () => undefined };

function run(
  argv: string[],
  over: {
    remote?: string;
    env?: NodeJS.ProcessEnv;
    sources?: GitHubAuthSources;
    projects?: ProjectCandidates;
  }
) {
  const out: string[] = [];
  const err: string[] = [];
  return runInitCli(argv, {
    io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
    env: over.env ?? {},
    gitRemote: () => over.remote,
    authSources: over.sources ?? withToken,
    listProjects: async () => over.projects ?? { projects: [], totalCount: 0 },
    loadDotenv: false,
  }).then((code) => ({ code, out: out.join(""), err: err.join("") }));
}

describe("parseGitHubRemote", () => {
  it.each([
    ["https://github.com/acme/widgets.git", "acme", "widgets"],
    ["https://github.com/acme/widgets", "acme", "widgets"],
    ["https://x-access-token:abc@github.com/acme/widgets.git", "acme", "widgets"],
    ["git@github.com:acme/widgets.git", "acme", "widgets"],
    ["ssh://git@github.com/acme/my.repo.git", "acme", "my.repo"],
  ])("reads %s", (url, owner, repo) => {
    expect(parseGitHubRemote(url)).toEqual({ owner, repo });
  });

  it("rejects other hosts", () => {
    expect(parseGitHubRemote("git@gitlab.com:acme/widgets.git")).toBeUndefined();
  });
});

describe("init CLI", () => {
  it("infers owner/repo from origin, checks the credential and prints both client blocks without a secret", async () => {
    const { code, out } = await run([], { remote: "git@github.com:acme/widgets.git" });
    expect(code).toBe(0);
    expect(out).toContain("Repository: acme/widgets (from git remote origin)");
    expect(out).toContain("Credential: token (env)");
    expect(out).toContain(
      "claude mcp add github-project-manager -e GITHUB_OWNER=acme -e GITHUB_REPO=widgets -- npx -y mcp-github-project-manager"
    );
    expect(out).toContain('env = { GITHUB_OWNER = "acme", GITHUB_REPO = "widgets" }');
    expect(out).toContain("Next: mcp-github-project-manager doctor");
    expect(out).not.toContain("SECRETVALUE");
  });

  it("prefers configured GITHUB_OWNER/GITHUB_REPO over the remote", async () => {
    const { out } = await run([], {
      remote: "git@github.com:acme/widgets.git",
      env: { GITHUB_OWNER: "other", GITHUB_REPO: "thing" },
    });
    expect(out).toContain("Repository: other/thing (from environment)");
  });

  it("fails with guidance when there is no remote or no credential", async () => {
    const noRemote = await run([], { remote: undefined });
    expect(noRemote.code).toBe(1);
    expect(noRemote.err).toContain("no `origin` remote");
    expect(noRemote.out).not.toContain("claude mcp add");

    const noAuth = await run([], { remote: "https://github.com/a/b", sources: noCredential });
    expect(noAuth.code).toBe(1);
    expect(noAuth.err).toContain("auth login --gh");
    expect(noAuth.out).toContain("claude mcp add");
  });

  it("lists the owner's open projects with the PROJECT_ID line to set", async () => {
    const { out } = await run([], {
      remote: "git@github.com:acme/widgets.git",
      projects: {
        totalCount: 12,
        projects: [
          {
            number: 5,
            title: "Roadmap",
            id: "PVT_abc",
            url: "https://github.com/orgs/acme/projects/5",
            closed: false,
          },
        ],
      },
    });
    expect(out).toContain("Projects of acme (open, 1 of 12");
    expect(out).toContain(
      "#5 Roadmap  PROJECT_ID=PVT_abc  https://github.com/orgs/acme/projects/5"
    );
  });

  it("does not look up projects when PROJECT_ID is already set", async () => {
    const { out } = await run([], {
      remote: "git@github.com:acme/widgets.git",
      env: { PROJECT_ID: "PVT_set" },
      projects: {
        totalCount: 1,
        projects: [{ number: 1, title: "X", id: "PVT_x", url: "u", closed: false }],
      },
    });
    expect(out).toContain("Project: PROJECT_ID=PVT_set (from environment)");
    expect(out).not.toContain("Projects of acme");
  });

  it("answers --help and rejects unknown arguments", async () => {
    expect((await run(["--help"], {})).out).toContain("Usage: mcp-github-project-manager init");
    expect((await run(["--bogus"], {})).code).toBe(2);
  });
});
