import {
  DASHBOARD_API_PREFIX,
  DASHBOARD_BRIEF_NAMES,
  type DashboardBriefName,
} from "../../../domain/dashboard/api";
import {
  ConfigurationError,
  GitHubApiError,
  RateLimitError,
  ResourceNotFoundError,
  ValidationError,
} from "../../../domain/errors";
import { type InsightRole, InsightRoleSchema } from "../../../domain/insights/types";
import {
  type DashboardApi,
  DashboardNotFoundError,
  DashboardUnavailableError,
} from "../../dashboard/DashboardApi";
import { InvalidEventCursorError } from "../../events/EventStore";
import { redactSecretPatterns } from "../../logger/redaction";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** A request the API refuses; carries the status the route answers. */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BadRequest("The agent id in the path is not valid percent-encoding");
  }
}

function pageParams(query: URLSearchParams): { limit: number; cursor?: string } {
  const raw = query.get("limit");
  let limit = DEFAULT_LIMIT;
  if (raw !== null) {
    limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new BadRequest(`limit must be an integer from 1 to ${MAX_LIMIT}`);
    }
  }
  const cursor = query.get("cursor") || undefined;
  return { limit, ...(cursor === undefined ? {} : { cursor }) };
}

function oneOf<T extends string>(query: URLSearchParams, name: string, allowed: readonly T[]) {
  const value = query.get(name);
  if (value === null || value === "") return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new BadRequest(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function optional(query: URLSearchParams, name: string): string | undefined {
  return query.get(name) || undefined;
}

/** A milestone is addressed by number or title. */
function milestoneParam(query: URLSearchParams): number | string | undefined {
  const raw = optional(query, "milestone");
  if (raw === undefined) return undefined;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

function capacityParam(query: URLSearchParams): number | undefined {
  const raw = optional(query, "capacity");
  if (raw === undefined) return undefined;
  const capacity = Number(raw);
  if (!Number.isFinite(capacity) || capacity <= 0) {
    throw new BadRequest("capacity must be a positive number");
  }
  return capacity;
}

/** The HTTP status and public message for an error a read can raise; undefined for a genuine bug (500). */
function describeError(error: unknown): { status: number; message: string } | undefined {
  if (error instanceof BadRequest) return { status: error.status, message: error.message };
  if (
    error instanceof ValidationError ||
    error instanceof InvalidEventCursorError ||
    (error instanceof Error && error.name === "ValidationError")
  ) {
    return { status: 400, message: error.message };
  }
  if (error instanceof DashboardNotFoundError || error instanceof ResourceNotFoundError) {
    return { status: 404, message: error.message };
  }
  if (error instanceof RateLimitError) {
    return { status: 429, message: redactSecretPatterns(error.message) };
  }
  if (error instanceof DashboardUnavailableError || error instanceof ConfigurationError) {
    return { status: 503, message: redactSecretPatterns(error.message) };
  }
  if (error instanceof GitHubApiError) {
    return { status: 502, message: redactSecretPatterns(error.message) };
  }
  return undefined;
}

/**
 * Read-only dashboard JSON API under `/api/v1` (ADR-016). GET only (any other
 * method is answered 405 by the router after authentication), every response is
 * `Cache-Control: no-store`, lists are contract-v2 `ListResult`s. The routes only
 * parse the query and delegate to {@link DashboardApi}; no business rule lives here.
 */
export function dashboardApiRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const api = deps.dashboardApi;
  if (!api) return [];
  return [
    {
      method: "GET",
      path: { prefix: DASHBOARD_API_PREFIX },
      auth: "inbound",
      async handle(_req, res, ctx) {
        res.setHeader("Cache-Control", "no-store");
        try {
          const body = await dispatch(api, ctx);
          if (body === undefined) {
            ctx.error(404, "Not found");
            return;
          }
          ctx.json(200, body);
        } catch (error) {
          const described = describeError(error);
          if (!described) throw error;
          ctx.error(described.status, described.message);
        }
      },
    },
  ];
}

/** Resolves one GET to its response body; undefined for an unknown path. */
async function dispatch(api: DashboardApi, ctx: HttpRouteContext): Promise<unknown> {
  const segments = ctx.pathname
    .slice(DASHBOARD_API_PREFIX.length)
    .split("/")
    .filter((s) => s !== "");
  const { query } = ctx;
  const [head, second, ...rest] = segments;
  if (rest.length > 0) return undefined;
  const projectId = () => api.resolveProjectId(optional(query, "projectId"));

  switch (head) {
    case "meta":
      return second === undefined ? api.meta() : undefined;

    case "attention": {
      if (second !== undefined) return undefined;
      const role = oneOf<InsightRole>(query, "role", InsightRoleSchema.options);
      if (role === undefined) {
        throw new BadRequest(`role is required: one of ${InsightRoleSchema.options.join(", ")}`);
      }
      return api.attention(projectId(), role);
    }

    case "insights":
      return second === undefined ? api.insights(projectId(), pageParams(query)) : undefined;

    case "briefs": {
      if (second === undefined) return undefined;
      if (!(DASHBOARD_BRIEF_NAMES as readonly string[]).includes(second)) return undefined;
      return api.brief(second as DashboardBriefName, projectId(), {
        sprintId: optional(query, "sprintId"),
        milestone: milestoneParam(query),
        capacity: capacityParam(query),
      });
    }

    case "agents":
      if (second !== undefined) return api.agent(decodePathSegment(second));
      return api.agents({
        ...pageParams(query),
        includeOffline: query.get("includeOffline") === "true",
      });

    case "sprints":
      if (second === "current") return api.currentSprint(projectId());
      if (second !== undefined) return undefined;
      return api.sprints(projectId(), {
        ...pageParams(query),
        status: optional(query, "status"),
      });

    case "milestones":
      if (second !== undefined) return undefined;
      return api.milestones({
        ...pageParams(query),
        status: oneOf(query, "status", ["open", "closed", "all"] as const),
      });

    case "events":
      if (second !== undefined) return undefined;
      return api.events({
        ...pageParams(query),
        resourceType: optional(query, "resourceType"),
        resourceId: optional(query, "resourceId"),
        kind: optional(query, "kind"),
      });

    case "audit":
      if (second !== undefined) return undefined;
      return api.audit({
        ...pageParams(query),
        actor: optional(query, "actor"),
        tool: optional(query, "tool"),
        outcome: oneOf(query, "outcome", ["success", "error"] as const),
      });

    case "doctor":
      return second === undefined ? api.doctor(optional(query, "projectId")) : undefined;

    default:
      return undefined;
  }
}
