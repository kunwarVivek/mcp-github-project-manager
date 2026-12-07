/**
 * HealthService - Centralized health check logic for system monitoring.
 *
 * Provides comprehensive health checks for all system components:
 * - GitHub connection status
 * - AI service availability and circuit breaker state
 * - Cache status and persistence
 *
 * @example
 * ```typescript
 * const healthService = new HealthService({
 *   aiFactory: AIServiceFactory.getInstance(),
 *   cache: ResourceCache.getInstance()
 * });
 *
 * const status = await healthService.check();
 * if (status.status === 'degraded') {
 *   console.log('System running in degraded mode');
 * }
 * ```
 */

import type { AIServiceFactory } from "../../services/ai/AIServiceFactory.js";
import type { CacheStats, ResourceCache } from "../cache/ResourceCache.js";
import type { GitHubAuthMode, GitHubAuthSource } from "../github/auth/GitHubAuth.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import type { CircuitBreakerState } from "../resilience/CircuitBreakerService.js";

/**
 * Health status for individual services
 */
/** One GitHub rate-limit bucket. `resetAt` is an ISO timestamp. */
export interface RateLimitBucketHealth {
  remaining: number;
  limit: number;
  resetAt?: string;
}

/** Why the GitHub probe failed, so an operator can tell the causes apart. */
export type GitHubFailureKind =
  | "not_configured"
  | "bad_credentials"
  | "missing_scope"
  | "rate_limited"
  | "network"
  | "unknown";

export interface GitHubFailureHealth {
  kind: GitHubFailureKind;
  /** HTTP status when GitHub answered. */
  status?: number;
  message: string;
}

export interface ServiceHealthStatus {
  github: {
    connected: boolean;
    /** Resolved credential tier and its provenance; never the token. */
    authentication?: { mode: GitHubAuthMode; source: GitHubAuthSource };
    /** Login of the authenticated principal (absent for App installation tokens). */
    viewer?: string;
    /** REST core bucket (kept for compatibility; same as `rateLimits.core`). */
    rateLimit?: {
      remaining: number;
      limit: number;
    };
    /** Both buckets: REST core and GraphQL. */
    rateLimits?: {
      core: RateLimitBucketHealth;
      graphql?: RateLimitBucketHealth;
    };
    error?: GitHubFailureHealth;
  };
  ai: {
    available: boolean;
    circuitState: CircuitBreakerState | "disabled";
    models: {
      available: string[];
      unavailable: string[];
    };
  };
  cache: {
    entries: number;
    persistenceEnabled: boolean;
    lastPersist?: string;
  };
}

/**
 * Overall system health status
 */
export interface HealthStatus {
  /**
   * Overall system status:
   * - 'healthy': All services operational
   * - 'degraded': Some services unavailable but system functional
   * - 'unhealthy': Critical services down
   */
  status: "healthy" | "degraded" | "unhealthy";

  /**
   * ISO timestamp of the health check
   */
  timestamp: string;

  /**
   * System uptime in seconds
   */
  uptime: number;

  /**
   * Individual service health status
   */
  services: ServiceHealthStatus;
}

/**
 * Dependencies for HealthService
 */
export interface HealthServiceDependencies {
  aiFactory?: AIServiceFactory;
  cache?: ResourceCache;
  githubFactory?: GitHubRepositoryFactory;
}

/**
 * HealthService provides centralized health checking for the system.
 *
 * It aggregates health status from multiple components and computes
 * an overall system health status.
 */
export class HealthService {
  private readonly aiFactory?: AIServiceFactory;
  private readonly cache?: ResourceCache;
  private readonly githubFactory?: GitHubRepositoryFactory;

  /**
   * Creates a new HealthService.
   *
   * @param deps - Optional dependencies for health checks
   */
  constructor(deps?: HealthServiceDependencies) {
    this.aiFactory = deps?.aiFactory;
    this.cache = deps?.cache;
    this.githubFactory = deps?.githubFactory;
  }

  /**
   * Perform a comprehensive health check.
   *
   * Checks all available services and computes overall status:
   * - 'unhealthy' if GitHub is not connected
   * - 'degraded' if AI is unavailable or circuit is open
   * - 'healthy' otherwise
   *
   * @returns Complete health status
   */
  async check(): Promise<HealthStatus> {
    const timestamp = new Date().toISOString();
    const uptime = process.uptime();

    // Check all services
    const [github, ai, cache] = await Promise.all([
      this.checkGitHub(),
      this.checkAI(),
      this.checkCache(),
    ]);

    // Compute overall status
    let status: HealthStatus["status"] = "healthy";

    // GitHub down = unhealthy (core functionality)
    if (!github.connected) {
      status = "unhealthy";
    }
    // AI unavailable or circuit open = degraded
    else if (!ai.available || ai.circuitState === "open") {
      status = "degraded";
    }

    return {
      status,
      timestamp,
      uptime,
      services: {
        github,
        ai,
        cache,
      },
    };
  }

  /**
   * Check GitHub connection status by querying the REST rate-limit endpoint,
   * which verifies connectivity and token validity and returns the REST core
   * and GraphQL buckets in one request (it does not consume quota).
   *
   * Fails honest: when no GitHub factory is wired or the call errors, reports
   * `connected: false` with the failure kind (bad credentials, missing scope,
   * rate limited, network) so an operator can act on it.
   */
  private async checkGitHub(): Promise<ServiceHealthStatus["github"]> {
    if (!this.githubFactory) {
      return {
        connected: false,
        error: {
          kind: "not_configured",
          message:
            "No GitHub credential available. Configure a GitHub App, GITHUB_TOKEN, SECRETS_DIR, or run `auth login`.",
        },
      };
    }

    const authentication = this.githubFactory.getAuthInfo();
    const octokit = this.githubFactory.getOctokit();

    let data: Awaited<ReturnType<typeof octokit.rest.rateLimit.get>>["data"];
    try {
      data = (await octokit.rest.rateLimit.get()).data;
    } catch (error) {
      return { connected: false, authentication, error: classifyGitHubFailure(error) };
    }

    const bucket = (b: {
      remaining: number;
      limit: number;
      reset: number;
    }): RateLimitBucketHealth => ({
      remaining: b.remaining,
      limit: b.limit,
      resetAt: new Date(b.reset * 1000).toISOString(),
    });
    const core = bucket(data.resources.core);
    const graphqlBucket = data.resources.graphql;

    // An App installation token has no user; the lookup is best-effort.
    let viewer: string | undefined;
    if (authentication.mode !== "app-installation") {
      try {
        viewer = (await octokit.rest.users.getAuthenticated()).data.login;
      } catch {
        viewer = undefined;
      }
    }

    return {
      connected: true,
      authentication,
      ...(viewer ? { viewer } : {}),
      rateLimit: { remaining: core.remaining, limit: core.limit },
      rateLimits: {
        core,
        ...(graphqlBucket ? { graphql: bucket(graphqlBucket) } : {}),
      },
    };
  }

  /**
   * Check AI service availability and circuit breaker state.
   *
   * @returns AI health status
   */
  private async checkAI(): Promise<ServiceHealthStatus["ai"]> {
    if (!this.aiFactory) {
      return {
        available: false,
        circuitState: "disabled",
        models: {
          available: [],
          unavailable: ["main", "research", "fallback", "prd"],
        },
      };
    }

    const isAvailable = this.aiFactory.isAIAvailable();
    const config = this.aiFactory.validateConfiguration();

    // Authoritative: the factory owns the resilience policy and reports
    // "disabled" only when resilience is genuinely off.
    const circuitState = this.aiFactory.getCircuitState();

    return {
      available: isAvailable,
      circuitState,
      models: {
        available: config.availableModels,
        unavailable: config.unavailableModels,
      },
    };
  }

  /**
   * Check cache status.
   *
   * @returns Cache health status
   */
  private async checkCache(): Promise<ServiceHealthStatus["cache"]> {
    if (!this.cache) {
      return {
        entries: 0,
        persistenceEnabled: false,
      };
    }

    const stats: CacheStats = this.cache.getStats();

    return {
      entries: stats.size,
      persistenceEnabled: stats.persistenceEnabled,
      lastPersist: stats.lastPersist,
    };
  }
}

/** Map a thrown Octokit/fetch error to an operator-actionable failure kind. */
function classifyGitHubFailure(error: unknown): GitHubFailureHealth {
  const e = (error ?? {}) as {
    status?: unknown;
    message?: unknown;
    response?: { headers?: Record<string, unknown> };
  };
  const status = typeof e.status === "number" ? e.status : undefined;
  const raw = typeof e.message === "string" ? e.message : String(error);
  // Messages can echo request details; keep the first line and bound it.
  const message = raw.split("\n")[0].slice(0, 200);
  const headers = e.response?.headers ?? {};

  if (status === 401) return { kind: "bad_credentials", status, message };
  if (status === 403 || status === 429) {
    if (String(headers["x-ratelimit-remaining"]) === "0" || status === 429) {
      return { kind: "rate_limited", status, message };
    }
    return { kind: "missing_scope", status, message };
  }
  if (status === undefined) return { kind: "network", message };
  return { kind: "unknown", status, message };
}
