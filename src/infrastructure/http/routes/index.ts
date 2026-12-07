import { a2aRoutes } from "./a2a";
import { aguiRoutes } from "./agui";
import { dashboardApiRoutes } from "./dashboard-api";
import { dashboardUiRoutes } from "./dashboard-ui";
import { eventRoutes } from "./events";
import { healthRoutes } from "./health";
import { mcpRoutes } from "./mcp";
import { oauthMetadataRoutes } from "./oauth-metadata";
import type { HttpRoute, HttpRouteDeps } from "./types";
import { webhookRoutes } from "./webhooks";

/**
 * THE ordered route list. The first route matching path and method wins, so a
 * feature registers with one line: import its factory and spread it below.
 * Keep specific paths ahead of any `{ prefix }` that would shadow them.
 *
 *   ...mcpRoutes(deps),      // remote MCP
 *   ...dashboardRoutes(deps) // static /ui
 */
export function buildRoutes(deps: HttpRouteDeps): HttpRoute[] {
  return [
    ...oauthMetadataRoutes(deps),
    ...webhookRoutes(deps),
    ...eventRoutes(deps),
    ...healthRoutes(deps),
    ...mcpRoutes(deps),
    ...dashboardApiRoutes(deps),
    ...dashboardUiRoutes(deps),
    ...aguiRoutes(deps),
    ...a2aRoutes(deps),
  ];
}

export type {
  HttpMethod,
  HttpRoute,
  HttpRouteContext,
  HttpRouteDeps,
  HttpRouteFactory,
  HttpRoutePath,
} from "./types";
