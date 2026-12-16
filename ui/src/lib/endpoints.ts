import type {
  DashboardAckResult,
  DashboardAgentActivity,
  DashboardAgentDetail,
  DashboardAttention,
  DashboardAuditSummary,
  DashboardBriefs,
  DashboardInsight,
  DashboardInsights,
  DashboardMeta,
  DashboardMilestone,
  DashboardPolicy,
  DashboardProjects,
  DashboardReviewQueue,
  DashboardSetup,
  DashboardSnoozeResult,
  DashboardTask,
  DashboardUnsnoozeResult,
} from "../../../src/domain/dashboard/api";
import type { InsightRole, InsightSeverity } from "../../../src/domain/insights";
import type { ApiClient } from "./api";

const API = "/api/v1";

export function getMeta(api: ApiClient, signal?: AbortSignal): Promise<DashboardMeta> {
  return api.get<DashboardMeta>(`${API}/meta`, signal);
}

// ---------------------------------------------------------------- records

const id = encodeURIComponent;

export const getTask = (api: ApiClient, number: number, signal?: AbortSignal) =>
  api.get<DashboardTask>(`${API}/tasks/${number}`, signal);

export const getMilestone = (api: ApiClient, number: number, signal?: AbortSignal) =>
  api.get<DashboardMilestone>(`${API}/milestones/${number}`, signal);

/** The release-readiness brief scoped to one milestone: its gates and blockers. */
export const getMilestoneReadiness = (api: ApiClient, number: number, signal?: AbortSignal) =>
  api.get<DashboardBriefs["release_readiness"]>(
    `${API}/briefs/release_readiness?milestone=${number}`,
    signal
  );

export const getInsight = (api: ApiClient, insightId: string, signal?: AbortSignal) =>
  api.get<DashboardInsight>(`${API}/insights/${id(insightId)}`, signal);

/** Every raised insight, strongest first (one page; the server caps it at 100). */
export const getInsights = (api: ApiClient, signal?: AbortSignal) =>
  api.get<DashboardInsights>(`${API}/insights?limit=100`, signal);

export const getAgent = (api: ApiClient, agentId: string, signal?: AbortSignal) =>
  api.get<DashboardAgentDetail>(`${API}/agents/${id(agentId)}`, signal);

/** One page of what an agent did, newest first. A page can be short while `pageInfo.hasMore` is true. */
export const getAgentActivity = (
  api: ApiClient,
  agentId: string,
  options: { limit?: number; cursor?: string } = {},
  signal?: AbortSignal
) => {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.cursor !== undefined && options.cursor !== "") params.set("cursor", options.cursor);
  const query = params.toString();
  return api.get<DashboardAgentActivity>(
    `${API}/agents/${id(agentId)}/activity${query === "" ? "" : `?${query}`}`,
    signal
  );
};

/** Work waiting for a verdict, longest wait first (the server caps `limit` at 100). */
export const getReviewQueue = (api: ApiClient, limit?: number, signal?: AbortSignal) =>
  api.get<DashboardReviewQueue>(
    `${API}/review-queue${limit === undefined ? "" : `?limit=${limit}`}`,
    signal
  );

export const getPolicy = (api: ApiClient, signal?: AbortSignal) =>
  api.get<DashboardPolicy>(`${API}/policy`, signal);

export const getSetup = (api: ApiClient, signal?: AbortSignal) =>
  api.get<DashboardSetup>(`${API}/setup`, signal);

export const getAuditSummary = (api: ApiClient, signal?: AbortSignal) =>
  api.get<DashboardAuditSummary>(`${API}/audit/summary`, signal);

export const getProjects = (api: ApiClient, signal?: AbortSignal) =>
  api.get<DashboardProjects>(`${API}/projects?limit=50`, signal);

// ---------------------------------------------------------------- attention

export interface AttentionQuery {
  role: InsightRole;
  limit?: number;
  cursor?: string;
  minSeverity?: InsightSeverity;
  /** Insight types to keep (comma-joined on the wire). */
  types?: readonly string[];
  /** Only insights that concern this agent. */
  agentId?: string;
}

/** The query string for `GET /attention`; unset and empty options are left out. */
export function attentionQuery(query: AttentionQuery): string {
  const params = new URLSearchParams({ role: query.role });
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined && query.cursor !== "") params.set("cursor", query.cursor);
  if (query.minSeverity !== undefined) params.set("minSeverity", query.minSeverity);
  if (query.types !== undefined && query.types.length > 0) {
    params.set("types", query.types.join(","));
  }
  if (query.agentId !== undefined && query.agentId !== "") params.set("agentId", query.agentId);
  return params.toString();
}

export const getAttention = (api: ApiClient, query: AttentionQuery, signal?: AbortSignal) =>
  api.get<DashboardAttention>(`${API}/attention?${attentionQuery(query)}`, signal);

export const ackInsight = (
  api: ApiClient,
  insightId: string,
  body: { role: InsightRole; ttlHours?: number },
  signal?: AbortSignal
) => api.post<DashboardAckResult>(`${API}/attention/${id(insightId)}/ack`, body, signal);

export const snoozeInsight = (
  api: ApiClient,
  insightId: string,
  body: { role: InsightRole; until: string },
  signal?: AbortSignal
) => api.post<DashboardSnoozeResult>(`${API}/attention/${id(insightId)}/snooze`, body, signal);

export const unsnoozeInsight = (
  api: ApiClient,
  insightId: string,
  role: InsightRole,
  signal?: AbortSignal
) =>
  api.delete<DashboardUnsnoozeResult>(
    `${API}/attention/${id(insightId)}/snooze?${new URLSearchParams({ role })}`,
    signal
  );
