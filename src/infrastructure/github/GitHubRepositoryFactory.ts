import { Octokit } from "@octokit/rest";
import type { RepoAllowList, RepoRef } from "../../domain/repo-ref";
import { isRepoAllowed, sameRepo } from "../../domain/repo-ref";
import { getSecret } from "../../env";
import type { GitHubAuth } from "./auth/GitHubAuth";
import { GitHubConfig } from "./GitHubConfig";
import { GitHubErrorHandler } from "./GitHubErrorHandler";
import { GitHubRequestExecutor } from "./GitHubRequestExecutor";
import { RateLimitManager } from "./RateLimitManager";
import { RepoNotAllowedError } from "./RepoNotAllowedError";
import { installRequestResilience, parseRequestTimeoutMs } from "./RequestResilience";
import { installRequestTrace } from "./RequestTrace";
import { GitHubDraftIssueRepository } from "./repositories/GitHubDraftIssueRepository";
import { GitHubFieldValueRepository } from "./repositories/GitHubFieldValueRepository";
import { GitHubIssueCommentRepository } from "./repositories/GitHubIssueCommentRepository";
import { GitHubIssueRepository } from "./repositories/GitHubIssueRepository";
import { GitHubLabelRepository } from "./repositories/GitHubLabelRepository";
import { GitHubMilestoneRepository } from "./repositories/GitHubMilestoneRepository";
import { GitHubProjectAnalyticsRepository } from "./repositories/GitHubProjectAnalyticsRepository";
import { GitHubProjectItemRepository } from "./repositories/GitHubProjectItemRepository";
import { GitHubProjectLinkingRepository } from "./repositories/GitHubProjectLinkingRepository";
import { GitHubProjectRepository } from "./repositories/GitHubProjectRepository";
import { GitHubProjectSearchRepository } from "./repositories/GitHubProjectSearchRepository";
import { GitHubProjectTemplateRepository } from "./repositories/GitHubProjectTemplateRepository";
import { GitHubProjectWorkflowRepository } from "./repositories/GitHubProjectWorkflowRepository";
import { GitHubPullRequestRepository } from "./repositories/GitHubPullRequestRepository";
import { GitHubSprintRepository } from "./repositories/GitHubSprintRepository";
import { GitHubStatusUpdateRepository } from "./repositories/GitHubStatusUpdateRepository";
import { GitHubSubIssueRepository } from "./repositories/GitHubSubIssueRepository";
import type { OctokitInstance } from "./types";

/**
 * The dated REST API version every request is pinned to (verified accepted by
 * api.github.com). Pinning here, once, keeps behavior independent of GitHub's
 * default version. GitHub Enterprise Server hosts that predate it must be
 * configured with a version they support.
 */
export const GITHUB_REST_API_VERSION = "2026-03-10";

export interface RepositoryFactoryOptions {
  baseUrl?: string;
  /**
   * Repositories (besides the configured default, always allowed) that
   * `forRepo()` may hand out: `owner/repo` or `owner/*` entries.
   */
  repoAllowList?: RepoAllowList;
  /** Per-request deadline in ms (0 = none); default `GITHUB_REQUEST_TIMEOUT_MS`, else 20 s. */
  requestTimeoutMs?: number;
}

/** One rate-limit budget per credential identity, shared by every factory built for it. */
const rateLimitByIdentity = new Map<string, RateLimitManager>();

export class GitHubRepositoryFactory {
  private readonly octokit: OctokitInstance;
  private readonly errorHandler: GitHubErrorHandler;
  private readonly config: GitHubConfig;
  private readonly executor: GitHubRequestExecutor;
  private readonly authInfo: Pick<GitHubAuth, "mode" | "source">;

  private readonly auth: GitHubAuth;
  private readonly repoAllowList: RepoAllowList;
  private readonly scoped = new Map<string, GitHubRepositoryFactory>();

  private constructor(
    auth: GitHubAuth,
    owner: string,
    repo: string,
    options: RepositoryFactoryOptions,
    shared?: {
      octokit: OctokitInstance;
      executor: GitHubRequestExecutor;
      errorHandler: GitHubErrorHandler;
    }
  ) {
    this.auth = auth;
    this.repoAllowList = [...(options.repoAllowList ?? []), `${owner}/${repo}`];
    this.config = GitHubConfig.create(owner, repo, undefined, this.repoAllowList);
    if (shared) {
      // A repo-scoped sibling: same client, so the rate-limit budget is shared.
      this.authInfo = { mode: auth.mode, source: auth.source };
      this.errorHandler = shared.errorHandler;
      this.octokit = shared.octokit;
      this.executor = shared.executor;
      return;
    }
    this.authInfo = { mode: auth.mode, source: auth.source };
    this.errorHandler = new GitHubErrorHandler();

    // The single Octokit construction site in the codebase. How requests are
    // authenticated (static token, OAuth user token, App installation) is the
    // auth object's concern, so this covers every repository the factory hands out.
    this.octokit = new Octokit({
      baseUrl: options.baseUrl || "https://api.github.com",
      ...auth.octokitAuth(),
    });
    this.octokit.hook.before("request", (requestOptions) => {
      requestOptions.headers["x-github-api-version"] = GITHUB_REST_API_VERSION;
    });
    installRequestResilience(this.octokit, this.errorHandler, {
      timeoutMs:
        options.requestTimeoutMs ?? parseRequestTimeoutMs(getSecret("GITHUB_REQUEST_TIMEOUT_MS")),
    });
    installRequestTrace(this.octokit);

    // One budget per credential identity: a per-call factory (new Octokit) must still
    // honour what earlier calls learned, or RATE_LIMIT_FLOOR never gates its first request.
    const identity = `${auth.mode}:${auth.source}`;
    let rateLimiter = rateLimitByIdentity.get(identity);
    if (!rateLimiter) {
      rateLimiter = new RateLimitManager();
      rateLimitByIdentity.set(identity, rateLimiter);
    }
    this.executor = GitHubRequestExecutor.for(this.octokit, rateLimiter);
  }

  getErrorHandler(): GitHubErrorHandler {
    return this.errorHandler;
  }

  /**
   * Returns the rate limit manager for proactive monitoring and backoff.
   */
  getRateLimitManager(): RateLimitManager {
    return this.executor.rateLimiter;
  }

  /** How the factory authenticates and where the credential came from. Never secret material. */
  getAuthInfo(): Pick<GitHubAuth, "mode" | "source"> {
    return this.authInfo;
  }

  /**
   * The factory for `repo`; absent or the configured default returns this
   * factory. A repository outside the allow-list throws `RepoNotAllowedError`
   * before any request is made. Siblings share this factory's Octokit (and so
   * its rate-limit budget) and are memoized per repository.
   */
  forRepo(repo?: RepoRef): GitHubRepositoryFactory {
    if (!repo || sameRepo(repo, this.config)) return this;
    if (!isRepoAllowed(this.repoAllowList, repo)) throw new RepoNotAllowedError(repo);
    const key = `${repo.owner}/${repo.repo}`.toLowerCase();
    let sibling = this.scoped.get(key);
    if (!sibling) {
      sibling = new GitHubRepositoryFactory(
        this.auth,
        repo.owner,
        repo.repo,
        { repoAllowList: this.repoAllowList },
        { octokit: this.octokit, executor: this.executor, errorHandler: this.errorHandler }
      );
      this.scoped.set(key, sibling);
    }
    return sibling;
  }

  /**
   * Returns the octokit instance for direct GraphQL queries
   */
  public getOctokit(): OctokitInstance {
    return this.octokit;
  }

  /**
   * Get the configuration
   */
  public getConfig(): GitHubConfig {
    return this.config;
  }

  /**
   * Execute a GraphQL query directly
   */
  public async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    return this.executor.graphql<T>(
      this.octokit,
      query,
      { owner: this.config.owner, repo: this.config.repo, ...variables },
      "executing GraphQL operation"
    );
  }

  /**
   * Creates an instance of an Issue Repository
   */
  createIssueRepository(): GitHubIssueRepository {
    return new GitHubIssueRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Milestone Repository
   */
  createMilestoneRepository(): GitHubMilestoneRepository {
    return new GitHubMilestoneRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Project Repository
   */
  createProjectRepository(): GitHubProjectRepository {
    return new GitHubProjectRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Sprint Repository
   */
  createSprintRepository(): GitHubSprintRepository {
    return new GitHubSprintRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Project Workflow Repository
   */
  createProjectWorkflowRepository(): GitHubProjectWorkflowRepository {
    return new GitHubProjectWorkflowRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Sub-Issue Repository
   *
   * Sub-issues allow creating parent-child hierarchies between issues.
   * Note: Sub-issue operations require the 'sub_issues' GraphQL feature flag,
   * which is handled automatically by the repository.
   */
  createSubIssueRepository(): GitHubSubIssueRepository {
    return new GitHubSubIssueRepository(this.octokit, this.config);
  }

  /**
   * Creates an instance of a Status Update Repository
   *
   * Status updates allow project managers to communicate project progress
   * with predefined status values (ON_TRACK, AT_RISK, OFF_TRACK, COMPLETE, INACTIVE).
   */
  createStatusUpdateRepository(): GitHubStatusUpdateRepository {
    return new GitHubStatusUpdateRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Pull Request Repository */
  createPullRequestRepository(): GitHubPullRequestRepository {
    return new GitHubPullRequestRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Label Repository */
  createLabelRepository(): GitHubLabelRepository {
    return new GitHubLabelRepository(this.octokit, this.config);
  }

  /** Creates an instance of an Issue Comment Repository */
  createIssueCommentRepository(): GitHubIssueCommentRepository {
    return new GitHubIssueCommentRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Projects v2 Draft Issue Repository */
  createDraftIssueRepository(): GitHubDraftIssueRepository {
    return new GitHubDraftIssueRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Projects v2 Field Value Repository */
  createFieldValueRepository(): GitHubFieldValueRepository {
    return new GitHubFieldValueRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Project Item Repository (draft conversion, item position) */
  createProjectItemRepository(): GitHubProjectItemRepository {
    return new GitHubProjectItemRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Project Search Repository (issue search, project item listing) */
  createProjectSearchRepository(): GitHubProjectSearchRepository {
    return new GitHubProjectSearchRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Project Template Repository (README, templates) */
  createProjectTemplateRepository(): GitHubProjectTemplateRepository {
    return new GitHubProjectTemplateRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Project Linking Repository (items, repository/team links) */
  createProjectLinkingRepository(): GitHubProjectLinkingRepository {
    return new GitHubProjectLinkingRepository(this.octokit, this.config);
  }

  /** Creates an instance of a Project Analytics Repository (paginated item read for metrics) */
  createProjectAnalyticsRepository(): GitHubProjectAnalyticsRepository {
    return new GitHubProjectAnalyticsRepository(this.octokit, this.config);
  }

  /**
   * Create the factory for the given credentials. This is the only way to
   * construct one; resolve credentials with `resolveGitHubAuth()`.
   */
  static fromAuth(
    auth: GitHubAuth,
    owner: string,
    repo: string,
    options: RepositoryFactoryOptions = {}
  ): GitHubRepositoryFactory {
    return new GitHubRepositoryFactory(auth, owner, repo, options);
  }
}
