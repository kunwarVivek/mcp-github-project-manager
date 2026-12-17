import type * as http from "node:http";
import { type BaseEvent, EventType } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { EventEncoder } from "@ag-ui/encoder";
import { z } from "zod";
import { InsightRoleSchema } from "../../../domain/insights/types";
import { ProjectNotAllowedError } from "../../github/ProjectScopeGuard";
import { AguiConnection, AguiHub } from "./agui-hub";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

// setTimeout's delay ceiling.
const MAX_TIMER_MS = 2 ** 31 - 1;

const ForwardedPropsSchema = z.object({
  role: InsightRoleSchema,
  projectId: z.string().min(1).optional(),
});

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`)
    .join("; ");
}

/**
 * `POST /agui` — AG-UI (https://docs.ag-ui.com) event stream for the dashboard.
 * Sequence: RUN_STARTED, STATE_SNAPSHOT, then STATE_DELTA / CUSTOM `domain_event`
 * as things change, RUN_FINISHED when the server stops. Registered only when
 * `deps.agui` is set (`AGUI_ENABLED`). Inbound auth is enforced by the server.
 */
export function aguiRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const { agui, logger } = deps;
  if (!agui) return [];
  const hub = new AguiHub(agui, deps.subscriptionManager, logger);

  const handle = async (
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    let json: unknown;
    try {
      json = JSON.parse(await ctx.readBody());
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 413) throw error;
      ctx.error(400, "Body must be a JSON AG-UI RunAgentInput");
      return;
    }
    const input = RunAgentInputSchema.safeParse(json);
    if (!input.success) {
      ctx.error(400, `Invalid RunAgentInput: ${describeIssues(input.error)}`);
      return;
    }
    const props = ForwardedPropsSchema.safeParse(input.data.forwardedProps);
    if (!props.success) {
      ctx.error(400, `Invalid forwardedProps (role is required): ${describeIssues(props.error)}`);
      return;
    }
    const { role } = props.data;
    const projectId = props.data.projectId ?? agui.defaultProjectId;
    if (!projectId) {
      ctx.error(400, "forwardedProps.projectId is required (no default project is configured)");
      return;
    }
    try {
      await agui.projectScope?.assertProject(projectId);
    } catch (error) {
      if (!(error instanceof ProjectNotAllowedError)) throw error;
      ctx.json(403, { error: `${error.message} ${error.hint}`, code: error.code });
      return;
    }
    const { threadId, runId } = input.data;

    // Liveness of this stream is the keep-alive comment, not the server-wide socket timeout.
    ctx.keepOpen();
    const encoder = new EventEncoder();
    res.writeHead(200, {
      "Content-Type": encoder.getContentType(),
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const connection = new AguiConnection(
      res,
      encoder,
      agui.maxQueue,
      () => hub.currentState(projectId, role),
      { threadId, runId }
    );
    connection.send({ type: EventType.RUN_STARTED, threadId, runId });

    const keepAlive = setInterval(() => connection.comment("keep-alive"), agui.keepAliveMs);
    keepAlive.unref();
    let expiryTimer: NodeJS.Timeout | undefined;
    let leave: (() => void) | undefined;
    const cleanup = (): void => {
      clearInterval(keepAlive);
      clearTimeout(expiryTimer);
      leave?.();
      leave = undefined;
    };
    let closed = false;
    res.on("close", () => {
      closed = true;
      cleanup();
      connection.end();
    });

    // A stream must not outlive the credential that opened it.
    const expiresAt = ctx.auth?.expiresAt ?? null;
    if (expiresAt !== null) {
      const armExpiry = (): void => {
        const remainingMs = expiresAt * 1000 - Date.now();
        if (remainingMs <= 0) {
          connection.end(
            runError("Credential expired; reconnect with a fresh token", "auth_expired")
          );
          return;
        }
        expiryTimer = setTimeout(armExpiry, Math.min(remainingMs, MAX_TIMER_MS));
        expiryTimer.unref();
      };
      armExpiry();
    }

    try {
      const session = await hub.join(projectId, role);
      if (closed || !connection.isOpen) {
        session.leave();
        return;
      }
      leave = session.leave;
      connection.send({ type: EventType.STATE_SNAPSHOT, snapshot: session.state });
      session.connect(connection);
    } catch (error) {
      logger.error("AG-UI state computation failed:", error);
      connection.end(
        runError(
          error instanceof Error ? error.message : "Dashboard state unavailable",
          "state_failed"
        )
      );
    }
  };

  const runError = (message: string, code: string): BaseEvent => ({
    type: EventType.RUN_ERROR,
    message,
    code,
  });

  return [
    {
      method: "POST",
      path: "/agui",
      auth: "inbound",
      handle,
      onStop() {
        hub.close();
      },
    },
  ];
}
