import type { McpServer } from "@modelcontextprotocol/server";
import type { InsightRole } from "../../domain/insights/types";
import { getLogger } from "../logger";

/** URI of a role's attention digest resource (see `registerResources`). */
export function attentionResourceUri(role: InsightRole): string {
  return `github://attention/${role}`;
}

/** URI of one worker agent's digest. */
export function workerAttentionResourceUri(agentId: string): string {
  return `github://attention/worker/${agentId}`;
}

interface Connection {
  server: McpServer;
  subscribed: Set<string>;
}

/**
 * Tells MCP clients that subscribed to `github://attention/{role}` the digest changed
 * (`notifications/resources/updated`), so an agent does not have to poll it. A server is
 * attached once per client connection; a client that never subscribes costs nothing.
 */
export class AttentionNotifier {
  private readonly connections = new Set<Connection>();
  private readonly logger = getLogger("AttentionNotifier");

  /** Advertises resource subscriptions on `server` and tracks what its client subscribes to. */
  attach(server: McpServer): void {
    const connection: Connection = { server, subscribed: new Set() };
    server.server.registerCapabilities({ resources: { subscribe: true } });
    server.server.setRequestHandler("resources/subscribe", async (request) => {
      connection.subscribed.add(request.params.uri);
      return {};
    });
    server.server.setRequestHandler("resources/unsubscribe", async (request) => {
      connection.subscribed.delete(request.params.uri);
      return {};
    });
    this.connections.add(connection);
  }

  /** Sends `resources/updated` for each role's digest to the connections subscribed to it. */
  async notify(roles: readonly InsightRole[], agentIds: readonly string[] = []): Promise<void> {
    const uris = roles.map(attentionResourceUri);
    if (roles.includes("worker")) uris.push(...agentIds.map(workerAttentionResourceUri));
    for (const connection of [...this.connections]) {
      for (const uri of uris) {
        if (!connection.subscribed.has(uri)) continue;
        try {
          await connection.server.server.sendResourceUpdated({ uri });
        } catch (error) {
          // The client is gone (or the server was closed): stop tracking it.
          this.logger.debug(
            `Dropping MCP connection after a failed resources/updated: ${error instanceof Error ? error.message : String(error)}`
          );
          this.connections.delete(connection);
          break;
        }
      }
    }
  }
}
