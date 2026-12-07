/**
 * Health check MCP tool for system monitoring.
 *
 * Provides the health_check tool which returns comprehensive
 * system health status including GitHub, AI, and cache services.
 */

import { z } from "zod";
import { AIServiceFactory } from "../../services/ai/AIServiceFactory.js";
import { ResourceCache } from "../cache/ResourceCache.js";
import { GitHubAuthUnavailableError } from "../github/auth/GitHubAuth.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import { HealthService } from "../health/index.js";
import { ToolTelemetry } from "./ToolTelemetry.js";
import type { ToolDefinition, ToolSchema } from "./ToolValidator.js";
import { createGitHubFactory } from "./tool-factory.js";

/**
 * Schema for health_check tool input (no parameters required)
 */
export const healthCheckSchema = z.object({});

export type HealthCheckArgs = z.infer<typeof healthCheckSchema>;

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
    cache: z.object({
      entries: z.number(),
      persistenceEnabled: z.boolean(),
      lastPersist: z.string().optional(),
    }),
  }),
  toolTelemetry: z.array(ToolMetricsSchema).optional(),
});

export type HealthStatusOutput = z.infer<typeof HealthStatusOutputSchema>;

/**
 * health_check MCP tool definition.
 *
 * Returns comprehensive system health status including:
 * - GitHub connection status
 * - AI service availability and circuit breaker state
 * - Cache status and persistence info
 */
export const healthCheckTool: ToolDefinition<HealthCheckArgs, HealthStatusOutput> = {
  name: "health_check",
  title: "Health Check",
  description:
    "Check system health and service availability. Returns status of GitHub connection, AI services, and cache.",
  schema: healthCheckSchema as unknown as ToolSchema<HealthCheckArgs>,
  outputSchema: HealthStatusOutputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true, // Makes an external call: GitHub REST rate-limit probe
  },
  examples: [
    {
      name: "Check system health",
      description: "Get the current health status of all system services",
      args: {},
    },
  ],
};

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
    cache: ResourceCache.getInstance(),
    githubFactory: createHealthGitHubFactory(),
  });

  const baseHealth = await healthService.check();
  const telemetryMetrics = ToolTelemetry.getInstance().getMetrics();

  return {
    ...baseHealth,
    ...(telemetryMetrics.length > 0 ? { toolTelemetry: telemetryMetrics } : {}),
  };
}
