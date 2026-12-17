import { container } from "../../../../container";
import { GITHUB_OWNER, getRepoAllowList } from "../../../../env";
import type { InsightService } from "../../../../services/insights/InsightService";
import type { AuditSummaryService } from "../../../../services/ops/AuditSummaryService";
import type { DoctorService } from "../../../../services/ops/DoctorService";
import type { SetupReadinessService } from "../../../../services/ops/SetupReadinessService";
import type { OpsPolicyStore } from "../../../agent/OpsPolicyStore";
import type { EventStore } from "../../../events/EventStore";
import type { EventSubscriptionManager } from "../../../events/EventSubscriptionManager";
import { ProjectScopeGuard, projectOwnerLookup } from "../../../github/ProjectScopeGuard";
import { currentPrincipal } from "../../../mcp/caller-context";
import type { MutationAuditLog } from "../../../observability/MutationAuditLog";
import { createGitHubFactory } from "../../tool-factory";

/**
 * The process-wide singletons a tool must share with the rest of the server
 * (ADR-006 documents the exception to "executors never resolve").
 *
 * Why these are resolved and not built per call: each one carries state that a
 * second instance would not see. The event store's memory buffer holds events
 * the publisher just wrote, the subscription manager is the one the SSE and
 * webhook transports notify, the audit log's write queue is flushed by its own
 * `query`, and the insight service memoizes the project snapshot the push
 * scheduler reads. Credential-bound services (`getPMS`) stay per-identity.
 */

export function getEventStore(): EventStore {
  return container.resolve<EventStore>("EventStore");
}

export function getSubscriptionManager(): EventSubscriptionManager {
  return container.resolve<EventSubscriptionManager>("EventSubscriptionManager");
}

export function getAuditLog(): MutationAuditLog {
  return container.resolve<MutationAuditLog>("MutationAuditLog");
}

export function getInsightService(): InsightService {
  return container.resolve<InsightService>("InsightService");
}

/** The team process policy (stale thresholds, work-loop gates); one cached instance per process. */
export function getOpsPolicyProvider(): OpsPolicyStore {
  return container.resolve<OpsPolicyStore>("OpsPolicyProvider");
}

export function getDoctorService(): DoctorService {
  return container.resolve<DoctorService>("DoctorService");
}

export function getSetupReadinessService(): SetupReadinessService {
  return container.resolve<SetupReadinessService>("SetupReadinessService");
}

export function getAuditSummaryService(): AuditSummaryService {
  return container.resolve<AuditSummaryService>("AuditSummaryService");
}

let tokenIdentity: string | undefined;

/** Login of the authenticated token, set by the server once it has resolved it. */
export function setTokenIdentity(login: string | undefined): void {
  tokenIdentity = login;
}

/**
 * Who a call without an agent id acts as: the remote request's principal, else
 * the token's login when known, else `"token"`.
 */
export function callerIdentity(agentId?: string): string {
  return agentId ?? currentPrincipal() ?? tokenIdentity ?? "token";
}

let projectScopeGuard: ProjectScopeGuard | undefined;

/**
 * The one project fence of the process, shared by the MCP dispatcher and the dashboard API so a
 * project's owner is looked up once. The allow-list is read on every check.
 */
export function getProjectScopeGuard(): ProjectScopeGuard {
  projectScopeGuard ??= new ProjectScopeGuard({
    lookupOwner: (id) =>
      projectOwnerLookup((query, vars) => createGitHubFactory().graphql(query, vars))(id),
    configuredOwner: () => GITHUB_OWNER,
    allowList: getRepoAllowList,
  });
  return projectScopeGuard;
}
