import { A2ATaskPool } from "../../services/a2a/A2ATaskPool";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import type { A2aConfig } from "../http/routes/a2a";
import { buildAgentCard } from "./agent-card";
import { PoolRequestHandler, type PoolRequestHandlerOptions } from "./PoolRequestHandler";

export interface A2aSettings {
  projectId: string;
  label: string;
  /** `A2A_PUBLIC_URL`; empty = derive from the bind address. */
  publicUrl: string;
  host: string;
  port: number;
  version: string;
}

/** Origin the agent card advertises: the configured public URL, else where this server listens. */
export function a2aBaseUrl(settings: Pick<A2aSettings, "publicUrl" | "host" | "port">): string {
  if (settings.publicUrl) return settings.publicUrl.replace(/\/+$/, "");
  const wildcard = settings.host === "0.0.0.0" || settings.host === "::";
  return `http://${wildcard ? "localhost" : settings.host}:${settings.port}`;
}

/**
 * `A2A_ENABLED` without a pool project is a configuration error, not a degraded mode:
 * a task has to live somewhere agents can claim it.
 */
export function createA2aConfig(
  factory: GitHubRepositoryFactory,
  settings: A2aSettings,
  guards: Pick<PoolRequestHandlerOptions, "actionPolicy" | "audit">
): A2aConfig {
  if (!settings.projectId) {
    throw new Error(
      "A2A_ENABLED requires A2A_PROJECT_ID: the GitHub Project (v2 node id, PVT_...) whose items are the task pool."
    );
  }
  const pool = new A2ATaskPool(factory, { projectId: settings.projectId, label: settings.label });
  const agentCard = buildAgentCard({ baseUrl: a2aBaseUrl(settings), version: settings.version });
  return { requestHandler: new PoolRequestHandler(pool, agentCard, guards), agentCard };
}
