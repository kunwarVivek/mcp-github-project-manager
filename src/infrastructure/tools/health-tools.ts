/** Executor behind `system.health_check`: GitHub and AI service health plus tool telemetry. */

import { z } from "zod";
import { AIServiceFactory } from "../../services/ai/AIServiceFactory.js";
import { GitHubAuthUnavailableError } from "../github/auth/GitHubAuth.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import { HealthService } from "../health/index.js";
import { ToolTelemetry } from "./ToolTelemetry.js";
import { createGitHubFactory } from "./tool-factory.js";

/**
 * Zod schema for health status output - matches HealthStatus interface
 */
export const ToolMetricsSchema = z.object({
  toolName: z.string(),
  totalCalls: z.number(),
  errorCount: z.number(),
  avgLatencyMs: z.number(),
  p95LatencyMs: z.number(),
  lastCalledAt: z.string().optional(),
});

const RateLimitBucketSchema = z.object({
  remaining: z.number(),
  limit: z.number(),
  resetAt: z.string().optional(),
});

export const HealthStatusOutputSchema = z.object({
  status: z.enum(["healthy", "degraded", "unhealthy"]),
  timestamp: z.string(),
  uptime: z.number(),
  services: z.object({
    github: z.object({
      connected: z.boolean(),
      authentication: z
        .object({
          mode: z.enum(["app-installation", "token", "oauth-user"]),
          source: z.string(),
        })
        .optional(),
      viewer: z.string().optional(),
      rateLimit: z
        .object({
          remaining: z.number(),
          limit: z.number(),
        })
        .optional(),
      rateLimits: z
        .object({ core: RateLimitBucketSchema, graphql: RateLimitBucketSchema.optional() })
        .optional(),
      error: z
        .object({
          kind: z.enum([
            "not_configured",
            "bad_credentials",
            "missing_scope",
            "rate_limited",
            "network",
            "unknown",
          ]),
          status: z.number().optional(),
          message: z.string(),
        })
        .optional(),
    }),
    ai: z.object({
      available: z.boolean(),
      circuitState: z.enum(["closed", "open", "half-open", "disabled"]),
      models: z.object({
        available: z.array(z.string()),
        unavailable: z.array(z.string()),
      }),
    }),
  }),
  toolTelemetry: z.array(ToolMetricsSchema).optional(),
});

export type HealthStatusOutput = z.infer<typeof HealthStatusOutputSchema>;

/**
 * The GitHub factory used to probe connectivity, or undefined when no
 * credential is available (e.g. the user has not run `auth login` yet): the
 * health check then reports GitHub as disconnected instead of failing outright.
 */
function createHealthGitHubFactory(): GitHubRepositoryFactory | undefined {
  try {
    return createGitHubFactory();
  } catch (error) {
    if (error instanceof GitHubAuthUnavailableError) return undefined;
    throw error;
  }
}

/**
 * Execute the health_check tool.
 *
 * Creates a HealthService with available dependencies and returns
 * the comprehensive health status.
 *
 * @returns The current system health status
 */
export async function executeHealthCheck(): Promise<HealthStatusOutput> {
  const healthService = new HealthService({
    aiFactory: AIServiceFactory.getInstance(),
    githubFactory: createHealthGitHubFactory(),
  });

  const baseHealth = await healthService.check();
  const telemetryMetrics = ToolTelemetry.getInstance().getMetrics();

  return {
    ...baseHealth,
    ...(telemetryMetrics.length > 0 ? { toolTelemetry: telemetryMetrics } : {}),
  };
}
