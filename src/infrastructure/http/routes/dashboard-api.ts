import type * as http from "node:http";
import { z } from "zod";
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
import {
  INSIGHT_TYPES,
  type InsightRole,
  InsightRoleSchema,
  InsightSeveritySchema,
  type InsightType,
} from "../../../domain/insights/types";
import { MCPErrorCode } from "../../../domain/mcp-types";
import { rootCause } from "../../../services/utils/ErrorMapper";
import {
  type BriefOptions,
  type DashboardApi,
  DashboardNotFoundError,
  DashboardPolicyDeniedError,
  DashboardProjectNotAllowedError,
  DashboardRefusedError,
  DashboardUnavailableError,
} from "../../dashboard/DashboardApi";
import { InvalidEventCursorError } from "../../events/EventStore";
import { redactSecretPatterns } from "../../logger/redaction";
import { buildWwwAuthenticate } from "../auth/InboundAuthenticator";
import { SHARED_TOKEN_PRINCIPAL } from "../auth/SharedBearerAuthenticator";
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
    throw new BadRequest("A path segment is not valid percent-encoding");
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

const MAX_DAYS = 365;

function daysParam(query: URLSearchParams): number | undefined {
  const raw = optional(query, "days");
  if (raw === undefined) return undefined;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new BadRequest(`days must be an integer from 1 to ${MAX_DAYS}`);
  }
  return days;
}

const MAX_LAST_N = 24;

function lastNParam(query: URLSearchParams): number | undefined {
  const raw = optional(query, "lastN");
  if (raw === undefined) return undefined;
  const lastN = Number(raw);
  if (!Number.isInteger(lastN) || lastN < 1 || lastN > MAX_LAST_N) {
    throw new BadRequest(`lastN must be an integer from 1 to ${MAX_LAST_N}`);
  }
  return lastN;
}

function listParam(query: URLSearchParams, name: string): string[] | undefined {
  const items = (query.get(name) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return items.length === 0 ? undefined : items;
}

/** A task or milestone is addressed by its positive issue / milestone number. */
function numberSegment(segment: string, what: string): number {
  const n = Number(segment);
  if (!/^\d+$/.test(segment) || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequest(`${what} must be a positive number, got "${segment}"`);
  }
  return n;
}

function isoParam(query: URLSearchParams, name: string): string | undefined {
  const raw = optional(query, name);
  if (raw === undefined) return undefined;
  if (Number.isNaN(Date.parse(raw))) throw new BadRequest(`${name} must be an ISO-8601 instant`);
  return raw;
}

/**
 * The HTTP status, public message and refusal code for an error a request can raise; undefined
 * for a genuine bug (500). A service failure arrives wrapped in `ToolFailure`: its cause decides.
 */
function describeError(
  thrown: unknown
): { status: number; message: string; code?: string } | undefined {
  const error = rootCause(thrown);
  if (error instanceof BadRequest) return { status: error.status, message: error.message };
  if (error instanceof DashboardPolicyDeniedError) {
    return { status: 403, message: error.message, code: error.code };
  }
  if (error instanceof DashboardProjectNotAllowedError) {
    return { status: 403, message: error.message, code: error.code };
  }
  if (error instanceof DashboardRefusedError) {
    return { status: error.status, message: error.message, code: error.code };
  }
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
  if (error instanceof GitHubApiError && error.mcpErrorCode === MCPErrorCode.RESOURCE_NOT_FOUND) {
    return { status: 404, message: redactSecretPatterns(error.message) };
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

/** A write refused because the OAuth token lacks the write scope. */
class InsufficientScope extends Error {
  constructor(readonly scope: string) {
    super(`Your sign-in lacks the ${scope} scope this change needs.`);
  }
}

/** A shared-token caller may always write; an OAuth caller needs the write scope. */
function requireWriteScope(ctx: HttpRouteContext, scope: string): void {
  if (ctx.auth?.method !== "oauth") return;
  if (!ctx.auth.scopes?.includes(scope)) throw new InsufficientScope(scope);
}

/** Who a dashboard write is attributed to: the JWT subject, else the shared-token principal. */
function viewerOf(ctx: HttpRouteContext): string {
  if (ctx.auth?.subject) return ctx.auth.subject;
  return ctx.auth?.method === "unauthenticated" ? "anonymous" : SHARED_TOKEN_PRINCIPAL;
}

const AckBody = z
  .object({
    role: InsightRoleSchema,
    ttlHours: z
      .number()
      .positive()
      .max(24 * 365)
      .optional(),
  })
  .strict();

const SnoozeBody = z
  .object({
    role: InsightRoleSchema,
    until: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "must be an ISO-8601 instant"),
  })
  .strict();

async function readJsonBody<S extends z.ZodType>(
  req: http.IncomingMessage,
  ctx: HttpRouteContext,
  schema: S
): Promise<z.infer<S>> {
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    throw new BadRequest("Content-Type must be application/json", 415);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await ctx.readBody());
  } catch (error) {
    if (error instanceof Error && "statusCode" in error) throw error;
    throw new BadRequest("The request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new BadRequest(
      parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")
    );
  }
  return parsed.data;
}

/** Heads served by GET; any other method on them is a 405, on anything else a 404. */
const READ_HEADS = new Set([
  "meta",
  "attention",
  "insights",
  "briefs",
  "agents",
  "tasks",
  "sprints",
  "milestones",
  "projects",
  "review-queue",
  "events",
  "audit",
  "doctor",
  "policy",
  "setup",
]);

function sendError(ctx: HttpRouteContext, error: unknown): void {
  const described = describeError(error);
  if (!described) throw error;
  if (described.code === undefined) ctx.error(described.status, described.message);
  else ctx.json(described.status, { error: described.message, code: described.code });
}

function segmentsOf(ctx: HttpRouteContext): string[] {
  return ctx.pathname
    .slice(DASHBOARD_API_PREFIX.length)
    .split("/")
    .filter((s) => s !== "");
}

/**
 * Dashboard JSON API under `/api/v1` (ADR-019). Reads are GET and delegate to
 * {@link DashboardApi}. The only writes are the insight ack, snooze and unsnooze
 * (`/attention/{id}/ack|snooze`): they take the same inbound authentication, obey the read-only
 * and deny-list policy, and are audited under the viewer. Every response is
 * `Cache-Control: no-store`; lists are contract-v2 `ListResult`s. No business rule lives here.
 */
export function dashboardApiRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const api = deps.dashboardApi;
  if (!api) return [];
  return [
    {
      method: "GET",
      path: { prefix: DASHBOARD_API_PREFIX },
      auth: "inbound",
      async handle(_req, _res, ctx) {
        try {
          const body = await dispatch(api, ctx);
          if (body === undefined) {
            ctx.error(404, "Not found");
            return;
          }
          ctx.json(200, body);
        } catch (error) {
          sendError(ctx, error);
        }
      },
    },
    {
      method: ["POST", "DELETE"],
      path: { prefix: DASHBOARD_API_PREFIX },
      auth: "inbound",
      async handle(req, res, ctx) {
        try {
          const body = await dispatchWrite(api, req, ctx, deps.dashboardWriteScope);
          if (body === undefined) {
            const [head, id, verb] = segmentsOf(ctx);
            const allow =
              head === "attention" && id !== undefined && verb === "ack"
                ? "POST"
                : head === "attention" && id !== undefined && verb === "snooze"
                  ? "POST, DELETE"
                  : head !== undefined && READ_HEADS.has(head)
                    ? "GET, HEAD"
                    : undefined;
            if (allow === undefined) ctx.error(404, "Not found");
            else {
              res.setHeader("Allow", allow);
              ctx.error(405, "Method Not Allowed");
            }
            return;
          }
          ctx.json(200, body);
        } catch (error) {
          if (error instanceof InsufficientScope) {
            deps.securityLog.record({
              type: "unauthorized_access",
              source: ctx.clientIp,
              details: {
                path: ctx.pathname,
                method: req.method,
                reason: "insufficient_scope",
                scope: error.scope,
                subject: ctx.auth?.subject,
              },
              severity: "medium",
            });
            res.setHeader(
              "WWW-Authenticate",
              buildWwwAuthenticate(
                {
                  ok: false,
                  status: 403,
                  error: "insufficient_scope",
                  reason: "scope_missing",
                  requiredScopes: [error.scope],
                },
                deps.inboundAuth.protectedResource?.url
              )
            );
            ctx.json(403, { error: error.message, code: "INSUFFICIENT_SCOPE", scope: error.scope });
            return;
          }
          sendError(ctx, error);
        }
      },
    },
  ];
}

/** Resolves one write to its response body; undefined when the method and path are not a write. */
async function dispatchWrite(
  api: DashboardApi,
  req: http.IncomingMessage,
  ctx: HttpRouteContext,
  writeScope: string
): Promise<unknown> {
  const [head, id, verb, ...rest] = segmentsOf(ctx);
  if (head !== "attention" || id === undefined || rest.length > 0) return undefined;
  const isWrite =
    (req.method === "POST" && (verb === "ack" || verb === "snooze")) ||
    (req.method === "DELETE" && verb === "snooze");
  if (isWrite) requireWriteScope(ctx, writeScope);
  const insightId = decodePathSegment(id);
  const viewer = viewerOf(ctx);
  const projectId = () => api.resolveProjectId(optional(ctx.query, "projectId"));

  if (req.method === "POST" && verb === "ack") {
    const body = await readJsonBody(req, ctx, AckBody);
    return api.ack(await projectId(), insightId, body, viewer);
  }
  if (req.method === "POST" && verb === "snooze") {
    const body = await readJsonBody(req, ctx, SnoozeBody);
    return api.snooze(await projectId(), insightId, body, viewer);
  }
  if (req.method === "DELETE" && verb === "snooze") {
    const role = oneOf<InsightRole>(ctx.query, "role", InsightRoleSchema.options);
    if (role === undefined) {
      throw new BadRequest(`role is required: one of ${InsightRoleSchema.options.join(", ")}`);
    }
    return api.unsnooze(await projectId(), insightId, role, viewer);
  }
  return undefined;
}

/** Resolves one GET to its response body; undefined for an unknown path. */
async function dispatch(api: DashboardApi, ctx: HttpRouteContext): Promise<unknown> {
  const segments = segmentsOf(ctx);
  const { query } = ctx;
  const [head, second, ...rest] = segments;
  const projectId = () => api.resolveProjectId(optional(query, "projectId"));
  /** For reads that only enrich with project data: no project is not an error. */
  const maybeProjectId = () => api.tryResolveProjectId(optional(query, "projectId"));

  if (head === "attention" && second !== undefined) return undefined;
  if (head === "agents" && second !== undefined && rest.length === 1 && rest[0] === "activity") {
    return api.agentActivity(decodePathSegment(second), pageParams(query));
  }
  if (rest.length > 0) return undefined;

  switch (head) {
    case "meta":
      return second === undefined ? api.meta() : undefined;

    case "attention": {
      const role = oneOf<InsightRole>(query, "role", InsightRoleSchema.options);
      if (role === undefined) {
        throw new BadRequest(`role is required: one of ${InsightRoleSchema.options.join(", ")}`);
      }
      const rawLimit = query.get("limit");
      const types = listParam(query, "types");
      for (const type of types ?? []) {
        if (!(INSIGHT_TYPES as readonly string[]).includes(type)) {
          throw new BadRequest(
            `types must be a comma-separated list of: ${INSIGHT_TYPES.join(", ")}`
          );
        }
      }
      return api.attention(await projectId(), role, {
        ...(rawLimit === null ? {} : { limit: pageParams(query).limit }),
        cursor: optional(query, "cursor"),
        minSeverity: oneOf(query, "minSeverity", InsightSeveritySchema.options),
        types: types as InsightType[] | undefined,
        agentId: optional(query, "agentId"),
      });
    }

    case "insights":
      if (second !== undefined) return api.insight(await projectId(), decodePathSegment(second));
      return api.insights(await projectId(), pageParams(query));

    case "briefs": {
      if (second === undefined) return undefined;
      if (!(DASHBOARD_BRIEF_NAMES as readonly string[]).includes(second)) return undefined;
      const options: BriefOptions = {
        sprintId: optional(query, "sprintId"),
        milestone: milestoneParam(query),
        capacity: capacityParam(query),
        days: daysParam(query),
        agentIds: listParam(query, "agentIds"),
        agentId: optional(query, "agentId"),
        lastN: lastNParam(query),
      };
      return api.brief(second as DashboardBriefName, await projectId(), options);
    }

    case "agents":
      if (second !== undefined) return api.agent(decodePathSegment(second), await maybeProjectId());
      return api.agents({
        ...pageParams(query),
        includeOffline: query.get("includeOffline") === "true",
      });

    case "tasks":
      return second === undefined
        ? undefined
        : api.task(numberSegment(second, "task number"), await maybeProjectId());

    case "sprints":
      if (second === "current") return api.currentSprint(await projectId());
      if (second !== undefined) return undefined;
      return api.sprints(await projectId(), {
        ...pageParams(query),
        status: optional(query, "status"),
      });

    case "milestones":
      if (second !== undefined) {
        return api.milestone(numberSegment(second, "milestone number"), await maybeProjectId());
      }
      return api.milestones({
        ...pageParams(query),
        status: oneOf(query, "status", ["open", "closed", "all"] as const),
      });

    case "projects":
      if (second !== undefined) return undefined;
      return api.projects({
        ...pageParams(query),
        status: oneOf(query, "status", ["active", "closed", "all"] as const),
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
      if (second === "summary") {
        return api.auditSummary({
          since: isoParam(query, "since"),
          until: isoParam(query, "until"),
        });
      }
      if (second !== undefined) return undefined;
      return api.audit({
        ...pageParams(query),
        actor: optional(query, "actor"),
        tool: optional(query, "tool"),
        outcome: oneOf(query, "outcome", ["success", "error"] as const),
      });

    case "review-queue":
      if (second !== undefined) return undefined;
      return api.reviewQueue(await projectId(), {
        ...(query.get("limit") === null ? {} : { limit: pageParams(query).limit }),
      });

    case "policy":
      return second === undefined ? api.policy() : undefined;

    case "setup":
      return second === undefined ? api.setup(await maybeProjectId()) : undefined;

    case "doctor":
      return second === undefined ? api.doctor(optional(query, "projectId")) : undefined;

    default:
      return undefined;
  }
}
