/**
 * Wires the operator-facing services ({@link SetupReadinessService},
 * {@link AuditSummaryService}, the inbound-auth description) to the server
 * configuration.
 */

import {
  DASHBOARD_ENABLED,
  EVENTS_ALLOW_UNAUTHENTICATED,
  getSecret,
  MCP_HTTP_ENABLED,
  OAUTH_AUDIENCE,
  OAUTH_ISSUER,
  PROJECT_ID,
  SSE_ENABLED,
  WEBHOOK_SECRET,
} from "../../env";
import { AuditSummaryService } from "../../services/ops/AuditSummaryService";
import type { DoctorService } from "../../services/ops/DoctorService";
import { type SetupContext, SetupReadinessService } from "../../services/ops/SetupReadinessService";
import { type AuthDescription, describeAuth } from "../http/auth/describeAuth";
import { findUiRoot } from "../http/routes/dashboard-ui";
import type { MutationAuditLog } from "../observability/MutationAuditLog";

/** `/mcp`, `/events/*` and `/api/v1/*` authentication as configured now. */
export function describeAuthFromEnv(): AuthDescription {
  return describeAuth({
    sharedToken: () => getSecret("EVENTS_AUTH_TOKEN"),
    oauth: OAUTH_ISSUER
      ? { issuer: OAUTH_ISSUER, audience: OAUTH_AUDIENCE, requiredScopes: [] }
      : undefined,
  });
}

export function setupContextFromEnv(): SetupContext {
  return {
    projectId: PROJECT_ID || undefined,
    eventsEnabled: SSE_ENABLED || WEBHOOK_SECRET !== "",
    dashboardEnabled: DASHBOARD_ENABLED,
    dashboardUiBuilt: findUiRoot() !== undefined,
    mcpHttpEnabled: MCP_HTTP_ENABLED,
    inboundAuth: describeAuthFromEnv().authMode,
    allowUnauthenticated: EVENTS_ALLOW_UNAUTHENTICATED,
  };
}

export function createSetupReadinessService(doctor: DoctorService): SetupReadinessService {
  return new SetupReadinessService({ doctor, context: setupContextFromEnv });
}

export function createAuditSummaryService(audit: MutationAuditLog): AuditSummaryService {
  return new AuditSummaryService(audit);
}
