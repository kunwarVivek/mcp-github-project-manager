import { execFileSync } from "node:child_process";
import { join } from "node:path";
import * as dotenv from "dotenv";
import { readGitHubAppCredentials } from "../infrastructure/github/auth/appCredentials";
import {
  type GitHubAuth,
  GitHubAuthUnavailableError,
} from "../infrastructure/github/auth/GitHubAuth";
import { GhTokenSource } from "../infrastructure/github/auth/gh/GhTokenSource";
import { type GhRunner, systemGhRunner } from "../infrastructure/github/auth/gh/ghRunner";
import { loadStoredOAuthAuth } from "../infrastructure/github/auth/oauth/StoredOAuthAuth";
import {
  type GitHubAuthSources,
  selectGitHubAuth,
} from "../infrastructure/github/auth/selectGitHubAuth";
import {
  isGhCliFallbackAllowed,
  readSecretFromTier,
  resolveSecretWithSource,
} from "../infrastructure/secrets/SecretProvider";
import { candidateLine, type ProjectCandidates } from "../services/ops/DoctorService";
import { type CliIo, processIo } from "./io";

export const INIT_USAGE = `Usage: mcp-github-project-manager init [options]

Infer GITHUB_OWNER/GITHUB_REPO from \`git remote get-url origin\`, check that a
GitHub credential resolves, list the owner's open projects with the PROJECT_ID
line to set, and print the config block for Claude Code and Codex.
Nothing is written to disk and no secret is printed.

Options:
  -e, --env-file <path>  .env file to read (default: .env in the working directory)
  -h, --help             Show this help
`;

const PACKAGE = "mcp-github-project-manager";
const SERVER_NAME = "github-project-manager";

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

/**
 * Owner and repository from a GitHub remote URL (https, scp-like ssh, ssh://),
 * or undefined when the remote is not on github.com.
 */
export function parseGitHubRemote(url: string): GitHubRepoRef | undefined {
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git:\/\/|[^@/\s]+@)github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      url.trim()
    );
  return match ? { owner: match[1], repo: match[2] } : undefined;
}

export interface InitCliDeps {
  readonly io?: CliIo;
  readonly env?: NodeJS.ProcessEnv;
  /** `git remote get-url origin`, or undefined when there is no such remote. */
  readonly gitRemote?: () => string | undefined;
  /** Credential sources; the server's chain minus the hermetic and `--token` tiers by default. */
  readonly authSources?: GitHubAuthSources;
  readonly ghRunner?: GhRunner;
  /** The owner's open projects (bounded); default: a GitHub lookup with the resolved credential. */
  readonly listProjects?: (auth: GitHubAuth, ref: GitHubRepoRef) => Promise<ProjectCandidates>;
  /** Load `.env` before reading config. Off in tests. */
  readonly loadDotenv?: boolean;
}

function originUrl(): string | undefined {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function defaultAuthSources(env: NodeJS.ProcessEnv, ghRunner: GhRunner): GitHubAuthSources {
  return {
    hermetic: () => false,
    appCredentials: () => readGitHubAppCredentials((name) => env[name]),
    cliToken: () => undefined,
    configuredToken: () => {
      const found = resolveSecretWithSource("GITHUB_TOKEN", env);
      if (!found) return undefined;
      const { source } = found;
      return { source, read: () => readSecretFromTier("GITHUB_TOKEN", source, env) };
    },
    storedOAuth: () => loadStoredOAuthAuth({ warn: () => undefined }),
    ghTokenSource: () =>
      isGhCliFallbackAllowed(env)
        ? new GhTokenSource({ runner: ghRunner, user: () => env.GH_CLI_USER })
        : undefined,
  };
}

/**
 * The owner's open projects through the server's own repository. That code
 * imports `src/env.ts` (via the logger), which refuses to load without
 * GITHUB_OWNER/GITHUB_REPO and parses `process.argv`, so both are set for the
 * import; the process is a one-shot CLI.
 */
async function lookupProjects(auth: GitHubAuth, ref: GitHubRepoRef): Promise<ProjectCandidates> {
  process.argv = [process.argv[0], process.argv[1]];
  process.env.GITHUB_OWNER ||= ref.owner;
  process.env.GITHUB_REPO ||= ref.repo;
  const { GitHubRepositoryFactory } = await import(
    "../infrastructure/github/GitHubRepositoryFactory"
  );
  const factory = GitHubRepositoryFactory.fromAuth(auth, ref.owner, ref.repo);
  const { projects, totalCount } = await factory.createProjectRepository().findByOwner(ref.owner);
  return {
    totalCount,
    projects: projects.map(({ number, title, id, url, closed }) => ({
      number,
      title,
      id,
      url,
      closed,
    })),
  };
}

function claudeCodeBlock({ owner, repo }: GitHubRepoRef): string {
  return `claude mcp add ${SERVER_NAME} -e GITHUB_OWNER=${owner} -e GITHUB_REPO=${repo} -- npx -y ${PACKAGE}`;
}

function codexBlock({ owner, repo }: GitHubRepoRef): string {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = "npx"`,
    `args = ["-y", "${PACKAGE}"]`,
    `env = { GITHUB_OWNER = "${owner}", GITHUB_REPO = "${repo}" }`,
  ].join("\n");
}

function formatProjects(owner: string, owned: ProjectCandidates): string {
  if (owned.projects.length === 0) {
    return `Projects: ${owner} has no open projects. Create one, then set PROJECT_ID to its node id.\n`;
  }
  return (
    `Projects of ${owner} (open, ${owned.projects.length} of ${owned.totalCount}, most recently updated first):\n` +
    `${owned.projects.map((project) => `  ${candidateLine(project)}`).join("\n")}\n` +
    "Set the PROJECT_ID line of the project the agents work on in your .env or the client's env.\n"
  );
}

const AUTH_HELP =
  "No GitHub credential resolves. Sign in with one of:\n" +
  `  ${PACKAGE} auth login --gh     (uses the GitHub CLI)\n` +
  `  ${PACKAGE} auth login          (OAuth device flow)\n` +
  "  export GITHUB_TOKEN=...        (a token with the repo and project scopes)\n";

/**
 * `mcp-github-project-manager init`. Must not import `src/env.ts`: the repository
 * is not configured yet, which is exactly what this command works out. Returns
 * the process exit code (0 only when the repository and a credential were found).
 */
export async function runInitCli(argv: string[], deps: InitCliDeps = {}): Promise<number> {
  const io = deps.io ?? processIo;
  const env = deps.env ?? process.env;

  let envFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      io.stdout(INIT_USAGE);
      return 0;
    }
    if (arg === "-e" || arg === "--env-file") {
      envFile = argv[++i];
      if (envFile === undefined) {
        io.stderr("--env-file needs a path.\n");
        return 2;
      }
    } else if (arg.startsWith("--env-file=")) {
      envFile = arg.slice("--env-file=".length);
    } else {
      io.stderr(`Unknown argument "${arg}".\n\n${INIT_USAGE}`);
      return 2;
    }
  }
  if (deps.loadDotenv !== false) {
    dotenv.config({ path: envFile ?? join(process.cwd(), ".env"), quiet: true });
  }

  let failed = false;

  const remote = (deps.gitRemote ?? originUrl)();
  const fromRemote = remote === undefined ? undefined : parseGitHubRemote(remote);
  const owner = env.GITHUB_OWNER || fromRemote?.owner;
  const repo = env.GITHUB_REPO || fromRemote?.repo;
  if (!owner || !repo) {
    failed = true;
    io.stderr(
      remote === undefined
        ? "Repository: no `origin` remote found. Run from a git checkout, or set GITHUB_OWNER and GITHUB_REPO.\n"
        : `Repository: origin (${remote}) is not a github.com repository. Set GITHUB_OWNER and GITHUB_REPO.\n`
    );
  } else {
    const origin = env.GITHUB_OWNER && env.GITHUB_REPO ? "environment" : "git remote origin";
    io.stdout(`Repository: ${owner}/${repo} (from ${origin})\n`);
  }

  const sources = deps.authSources ?? defaultAuthSources(env, deps.ghRunner ?? systemGhRunner);
  let auth: GitHubAuth | undefined;
  try {
    auth = selectGitHubAuth(sources);
    io.stdout(`Credential: ${auth.mode} (${auth.source})\n`);
  } catch (error) {
    if (!(error instanceof GitHubAuthUnavailableError)) throw error;
    failed = true;
    io.stderr(AUTH_HELP);
  }

  if (owner && repo) {
    const ref = { owner, repo };
    if (env.PROJECT_ID) {
      io.stdout(`Project: PROJECT_ID=${env.PROJECT_ID} (from environment)\n`);
    } else if (auth) {
      try {
        io.stdout(formatProjects(owner, await (deps.listProjects ?? lookupProjects)(auth, ref)));
      } catch (error) {
        io.stderr(
          `Projects: could not list the projects of ${owner}: ${error instanceof Error ? error.message : String(error)}\n`
        );
      }
    }
    io.stdout(
      `\nClaude Code:\n  ${claudeCodeBlock(ref)}\n\nCodex (~/.codex/config.toml):\n${codexBlock(ref)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n\n` +
        "The credential is resolved when the server starts (see `auth status`); no token is part of this config.\n" +
        `\nNext: ${PACKAGE} doctor\n`
    );
  }
  return failed ? 1 : 0;
}
